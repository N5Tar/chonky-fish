import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { X509Certificate, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureSignerBinary,
  resolveSigningStore,
  validateBundleId,
  validateDesignatedRequirement,
} from '../sign.mjs'

if (process.platform !== 'darwin') {
  console.log('SKIP macOS signing tests')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const signScript = resolve(here, '../sign.mjs')
const buildScript = resolve(here, '../build.mjs')

function run(cmd, args = [], opts = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...opts })
  if (result.error) throw result.error
  return result
}

function mustRun(cmd, args = [], opts = {}) {
  const result = run(cmd, args, opts)
  assert.equal(result.status, 0, `${cmd} ${args.join(' ')} failed:\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  return result
}

function codesignInfo(appPath) {
  const result = mustRun('/usr/bin/codesign', ['-dvvv', appPath])
  const combined = `${result.stdout}\n${result.stderr}`
  const cdhash = combined.match(/^CDHash=([0-9a-f]+)$/m)?.[1] || ''
  const signature = combined.match(/^Signature=(.+)$/m)?.[1] || ''
  const authority = combined.match(/^Authority=(.+)$/m)?.[1] || ''
  return { cdhash, signature, authority, raw: combined }
}

function extractDR(appPath) {
  const result = mustRun('/usr/bin/codesign', ['-d', '-r', '-', appPath])
  const dr = result.stdout.match(/^designated => (.+)$/m)?.[1]?.trim()
  assert.ok(dr, `Missing designated requirement for ${appPath}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  return dr
}

function createTestApp(rootDir, appDir, { bundleId, versionTag }) {
  const contents = join(appDir, 'Contents')
  const macos = join(contents, 'MacOS')
  const frameworks = join(contents, 'Frameworks')
  const resources = join(contents, 'Resources')
  const src = join(rootDir, `src-${versionTag}-${bundleId}`)
  mkdirSync(macos, { recursive: true })
  mkdirSync(frameworks, { recursive: true })
  mkdirSync(resources, { recursive: true })
  mkdirSync(src, { recursive: true })

  const libVal = versionTag === 'v1' ? 101 : versionTag === 'v2' ? 202 : 303
  writeFileSync(join(src, 'lib.c'), `int sample_value(void) { return ${libVal}; }\n`)
  writeFileSync(join(src, 'helper.c'), [
    '#include <stdio.h>',
    'extern int sample_value(void);',
    `int main(void) { printf("helper:${versionTag}:%d\\n", sample_value()); return 0; }`,
    '',
  ].join('\n'))
  writeFileSync(join(src, 'main.c'), [
    '#include <stdio.h>',
    `int main(void) { printf("app:${versionTag}\\n"); return 0; }`,
    '',
  ].join('\n'))

  mustRun('/usr/bin/clang', [
    '-arch', 'arm64', '-mmacosx-version-min=14.0',
    '-dynamiclib', '-install_name', '@rpath/libsample.1.dylib',
    join(src, 'lib.c'), '-o', join(frameworks, 'libsample.1.dylib'),
  ])
  mustRun('/usr/bin/clang', [
    '-arch', 'arm64', '-mmacosx-version-min=14.0',
    `-L${frameworks}`, '-lsample.1', '-Wl,-rpath,@executable_path/../Frameworks',
    join(src, 'helper.c'), '-o', join(macos, 'HelperBin'),
  ])
  mustRun('/usr/bin/clang', [
    '-arch', 'arm64', '-mmacosx-version-min=14.0',
    join(src, 'main.c'), '-o', join(macos, 'ChonkyFishPet'),
  ])

  const scriptPath = join(macos, 'FishPanel')
  writeFileSync(scriptPath, `#!/usr/bin/env node\nconsole.log('script:${versionTag}')\n`, { mode: 0o755 })
  chmodSync(scriptPath, 0o755)
  writeFileSync(join(resources, 'data.txt'), `payload:${versionTag}:${bundleId}\n`)
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>ChonkyFishPet</string>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>ChonkyFishTest</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${versionTag}</string>
</dict></plist>
`)
  return { appDir, libVal }
}

function isolatedEnv(baseDir, homeRoot, extra = {}) {
  const fakeHome = join(baseDir, 'fake-home')
  const fakeTmp = join(baseDir, 'tmp')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(fakeTmp, { recursive: true })
  return {
    PATH: process.env.PATH,
    HOME: fakeHome,
    CHONKYFISH_DESKTOP_HOME: homeRoot,
    TMPDIR: fakeTmp,
    ...extra,
  }
}

function signCLI(args, env) {
  return run(process.execPath, [signScript, ...args], { env })
}

let passed = 0
function pass(name) {
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const realSearchListBefore = mustRun('/usr/bin/security', ['list-keychains']).stdout
const realIdentitiesBefore = mustRun('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']).stdout
const testRoot = mkdtempSync(join(realpathSync(tmpdir()), 'chonkyfish-sign-test-'))
const keychainsToLock = []

try {
  // 1. Unit checks for bundleId and designated requirement validation
  assert.equal(validateBundleId('local.chonkyfish.pet'), 'local.chonkyfish.pet')
  assert.throws(() => validateBundleId('local.bad"id'))
  assert.throws(() => validateBundleId(''))
  const sampleSha1 = '0123456789ABCDEF0123456789ABCDEF01234567'
  validateDesignatedRequirement(
    `identifier "local.chonkyfish.pet" and certificate leaf = H"${sampleSha1.toLowerCase()}"`,
    { bundleId: 'local.chonkyfish.pet', expectedSha1: sampleSha1 },
  )
  validateDesignatedRequirement(
    'anchor apple generic and identifier "local.chonkyfish.pet" and certificate leaf[subject.OU] = "ABCDE12345"',
    { bundleId: 'local.chonkyfish.pet' },
  )
  assert.throws(() => validateDesignatedRequirement('identifier "local.chonkyfish.pet"', { bundleId: 'local.chonkyfish.pet' }))
  assert.throws(() => validateDesignatedRequirement('cdhash H"deadbeef"', { bundleId: 'local.chonkyfish.pet' }))
  assert.throws(() => validateDesignatedRequirement('# designated => cdhash H"deadbeef"', { bundleId: 'local.chonkyfish.pet' }))
  assert.throws(() => validateDesignatedRequirement(
    `identifier "local.chonkyfish.other" and certificate leaf = H"${sampleSha1.toLowerCase()}"`,
    { bundleId: 'local.chonkyfish.pet', expectedSha1: sampleSha1 },
  ))
  assert.throws(() => validateDesignatedRequirement(
    'identifier "local.chonkyfish.pet" and certificate leaf = H"ffffffffffffffffffffffffffffffffffffffff"',
    { bundleId: 'local.chonkyfish.pet', expectedSha1: sampleSha1 },
  ))
  pass('bundle identifier and designated requirement validators')

  // 2. Managed local signing across two distinct real macOS apps
  const base1 = join(testRoot, 'iso1')
  const home1 = join(base1, 'product-home')
  const env1 = isolatedEnv(base1, home1)
  const store1 = resolveSigningStore({ homeRoot: home1, env: env1 })
  keychainsToLock.push(store1.keychain)

  const v1 = createTestApp(testRoot, join(base1, 'AppV1.app'), { bundleId: 'local.chonkyfish.pet', versionTag: 'v1' })
  const v2 = createTestApp(testRoot, join(base1, 'AppV2.app'), { bundleId: 'local.chonkyfish.pet', versionTag: 'v2' })
  // Simulate existing ad-hoc signature before upgrading to fixed local signing.
  mustRun('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', v1.appDir])

  const r1 = signCLI(['--json', v1.appDir], env1)
  assert.equal(r1.status, 0, r1.stderr || r1.stdout)
  const out1 = JSON.parse(r1.stdout)
  assert.equal(out1.ok, true)
  assert.equal(out1.mode, 'managed-local')
  assert.equal(out1.created, true)
  assert.match(out1.sha1, /^[0-9A-F]{40}$/)

  const r2 = signCLI(['--json', v2.appDir], env1)
  assert.equal(r2.status, 0, r2.stderr || r2.stdout)
  const out2 = JSON.parse(r2.stdout)
  assert.equal(out2.ok, true)
  assert.equal(out2.mode, 'managed-local')
  assert.equal(out2.created, false)
  assert.equal(out2.sha1, out1.sha1)
  assert.equal(out2.sha256, out1.sha256)

  const info1 = codesignInfo(v1.appDir)
  const info2 = codesignInfo(v2.appDir)
  assert.ok(info1.cdhash && info2.cdhash)
  assert.notEqual(info1.cdhash, info2.cdhash, 'v1 and v2 must have different cdhashes')
  assert.notEqual(info1.signature, 'adhoc')
  assert.notEqual(info2.signature, 'adhoc')
  assert.equal(info1.authority, 'ChonkyFish Local Code Signing')
  assert.equal(info2.authority, 'ChonkyFish Local Code Signing')

  mustRun('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=4', v1.appDir])
  mustRun('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=4', v2.appDir])

  // Verify Apple Silicon execution including @rpath dylib-linked helper
  assert.equal(mustRun(join(v1.appDir, 'Contents/MacOS/ChonkyFishPet')).stdout.trim(), 'app:v1')
  assert.equal(mustRun(join(v1.appDir, 'Contents/MacOS/HelperBin')).stdout.trim(), `helper:v1:${v1.libVal}`)
  assert.equal(mustRun(join(v2.appDir, 'Contents/MacOS/ChonkyFishPet')).stdout.trim(), 'app:v2')
  assert.equal(mustRun(join(v2.appDir, 'Contents/MacOS/HelperBin')).stdout.trim(), `helper:v2:${v2.libVal}`)

  const dr1 = extractDR(v1.appDir)
  const dr2 = extractDR(v2.appDir)
  assert.equal(dr1, dr2)
  assert.equal(dr1, `identifier "local.chonkyfish.pet" and certificate leaf = H"${out1.sha1.toLowerCase()}"`)
  assert.doesNotMatch(dr1, /\bcdhash\b/i)

  // Bidirectional codesign -R cross-version verification
  mustRun('/usr/bin/codesign', ['--verify', '--strict', `-R=${dr1}`, v2.appDir])
  mustRun('/usr/bin/codesign', ['--verify', '--strict', `-R=${dr2}`, v1.appDir])
  pass('managed local signing creates once, reuses across v1/v2, executes, and passes bidirectional -R')

  // 3. Keychain & file hygiene + non-extractable private key
  assert.equal(statSync(store1.dir).mode & 0o777, 0o700)
  assert.equal(statSync(store1.keychain).mode & 0o777, 0o600)
  assert.equal(statSync(store1.secret).mode & 0o777, 0o600)
  assert.equal(statSync(store1.identity).mode & 0o777, 0o600)
  assert.equal(statSync(store1.helper).mode & 0o777, 0o700)
  for (const name of readdirSync(store1.dir)) {
    assert.doesNotMatch(name, /\.(?:pem|key|p12|pfx)$/i, `must not persist raw key material: ${name}`)
  }
  const secret1 = readFileSync(store1.secret, 'utf8').trim()
  mustRun('/usr/bin/security', ['unlock-keychain', '-p', secret1, store1.keychain])
  const exportAttempt = run('/usr/bin/security', [
    'export', '-k', store1.keychain, '-t', 'identities', '-f', 'pkcs12',
    '-P', 'dummy-export-pass', '-o', join(base1, 'leaked.p12'),
  ])
  mustRun('/usr/bin/security', ['lock-keychain', store1.keychain])
  assert.notEqual(exportAttempt.status, 0, 'private key must be non-extractable (-x)')
  assert.equal(existsSync(join(base1, 'leaked.p12')), false)
  pass('private key hygiene, strict permissions, and non-extractable (-x) enforcement')

  // 4. Different identity, different bundleId, and tamper rejection
  const base2 = join(testRoot, 'iso2')
  const home2 = join(base2, 'product-home')
  const env2 = isolatedEnv(base2, home2)
  keychainsToLock.push(resolveSigningStore({ homeRoot: home2, env: env2 }).keychain)
  const otherCertApp = createTestApp(testRoot, join(base2, 'AppOtherCert.app'), { bundleId: 'local.chonkyfish.pet', versionTag: 'v3' })
  const rOtherCert = signCLI(['--json', otherCertApp.appDir], env2)
  assert.equal(rOtherCert.status, 0, rOtherCert.stderr)
  assert.notEqual(JSON.parse(rOtherCert.stdout).sha1, out1.sha1)
  assert.notEqual(run('/usr/bin/codesign', ['--verify', '--strict', `-R=${dr1}`, otherCertApp.appDir]).status, 0)

  const otherIdApp = createTestApp(testRoot, join(base1, 'AppOtherId.app'), { bundleId: 'local.chonkyfish.other', versionTag: 'v3' })
  const rOtherId = signCLI(['--json', otherIdApp.appDir], env1)
  assert.equal(rOtherId.status, 0, rOtherId.stderr)
  assert.notEqual(run('/usr/bin/codesign', ['--verify', '--strict', `-R=${dr1}`, otherIdApp.appDir]).status, 0)

  const tamperedPath = join(v1.appDir, 'Contents/Resources/data.txt')
  const originalData = readFileSync(tamperedPath)
  writeFileSync(tamperedPath, 'tampered\n')
  assert.notEqual(run('/usr/bin/codesign', ['--verify', '--deep', '--strict', v1.appDir]).status, 0)
  writeFileSync(tamperedPath, originalData)
  mustRun('/usr/bin/codesign', ['--verify', '--deep', '--strict', v1.appDir])
  pass('rejects different signing identity, different bundleId, and tampered bundle')

  // 5. Explicit identity mode via isolated temporary keychain + password file (SHA-1 & CN)
  const expDir = join(testRoot, 'explicit')
  mkdirSync(expDir, { recursive: true, mode: 0o700 })
  const expCN = 'ChonkyFish Explicit Test Cert'
  const expCnf = join(expDir, 'exp.cnf')
  const expKey = join(expDir, 'exp.key')
  const expCert = join(expDir, 'exp.pem')
  const expP12 = join(expDir, 'exp.p12')
  const expP12PassFile = join(expDir, 'p12.pass')
  const expKc = join(expDir, 'explicit.keychain-db')
  const expKcPassFile = join(expDir, 'kc.pass')
  keychainsToLock.push(expKc)

  writeFileSync(expCnf, `[ req ]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[ dn ]\nCN=${expCN}\n[ ext ]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\nsubjectKeyIdentifier=hash\n`, { mode: 0o600 })
  mustRun('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '30', '-config', expCnf, '-keyout', expKey, '-out', expCert])
  const expSha1 = new X509Certificate(readFileSync(expCert, 'utf8')).fingerprint.replaceAll(':', '').toUpperCase()
  const p12Pass = randomBytes(24).toString('hex')
  const kcPass = randomBytes(24).toString('hex')
  writeFileSync(expP12PassFile, p12Pass, { mode: 0o600 })
  writeFileSync(expKcPassFile, `${kcPass}\n`, { mode: 0o600 })
  mustRun('/usr/bin/openssl', ['pkcs12', '-export', '-out', expP12, '-name', expCN, '-inkey', expKey, '-in', expCert, '-passout', `file:${expP12PassFile}`])
  const cachedHelper = realpathSync(ensureSignerBinary())
  mustRun('/usr/bin/security', ['create-keychain', '-p', kcPass, expKc])
  mustRun('/usr/bin/security', ['set-keychain-settings', expKc])
  mustRun('/usr/bin/security', ['unlock-keychain', '-p', kcPass, expKc])
  mustRun('/usr/bin/security', ['import', expP12, '-k', expKc, '-P', p12Pass, '-f', 'pkcs12', '-x', '-T', cachedHelper, '-T', '/usr/bin/codesign'])
  mustRun('/usr/bin/security', ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', kcPass, expKc])
  mustRun('/usr/bin/security', ['lock-keychain', expKc])

  const expApp1 = createTestApp(testRoot, join(expDir, 'ExpV1.app'), { bundleId: 'local.chonkyfish.pet', versionTag: 'v1' })
  const expApp2 = createTestApp(testRoot, join(expDir, 'ExpV2.app'), { bundleId: 'local.chonkyfish.pet', versionTag: 'v2' })
  const expEnv = isolatedEnv(expDir, join(expDir, 'unused-home'))
  const er1 = signCLI(['--json', '--identity', expSha1, '--keychain', expKc, '--keychain-password-file', expKcPassFile, expApp1.appDir], expEnv)
  assert.equal(er1.status, 0, er1.stderr || er1.stdout)
  const er2 = signCLI(['--json', '--keychain', expKc, '--keychain-password-file', expKcPassFile, expApp2.appDir], {
    ...expEnv,
    CHONKYFISH_MACOS_SIGN_IDENTITY: expCN,
  })
  assert.equal(er2.status, 0, er2.stderr || er2.stdout)
  const expDr1 = extractDR(expApp1.appDir)
  const expDr2 = extractDR(expApp2.appDir)
  assert.equal(expDr1, expDr2)
  mustRun('/usr/bin/codesign', ['--verify', '--deep', '--strict', expApp1.appDir])
  mustRun('/usr/bin/codesign', ['--verify', '--deep', '--strict', expApp2.appDir])
  mustRun('/usr/bin/codesign', ['--verify', '--strict', `-R=${expDr1}`, expApp2.appDir])
  mustRun('/usr/bin/codesign', ['--verify', '--strict', `-R=${expDr2}`, expApp1.appDir])
  assert.notEqual(run('/usr/bin/codesign', ['--verify', '--strict', `-R=${dr1}`, expApp1.appDir]).status, 0)
  pass('explicit identity mode works by SHA-1 and CN without modifying global search list')

  // 6. Failure scenarios: never fall back to adhoc or silently rotate identity
  const failDir = join(testRoot, 'failures')
  const failApp = createTestApp(testRoot, join(failDir, 'Fail.app'), { bundleId: 'local.chonkyfish.pet', versionTag: 'v1' })
  const pristineEnv = isolatedEnv(join(failDir, 'pristine'), join(failDir, 'pristine-home'))

  assert.notEqual(signCLI(['--identity', '-', failApp.appDir], pristineEnv).status, 0)
  assert.notEqual(signCLI(['--identity', 'Missing Identity XYZ 999', failApp.appDir], pristineEnv).status, 0)
  assert.notEqual(codesignInfo(failApp.appDir).authority, 'ChonkyFish Local Code Signing')
  assert.notEqual(signCLI(['--no-create', failApp.appDir], pristineEnv).status, 0)
  assert.equal(existsSync(resolveSigningStore({ homeRoot: join(failDir, 'pristine-home'), env: pristineEnv }).dir), false)

  // An existing empty directory may belong to a concurrent first install.
  const emptyStore = resolveSigningStore({ env: pristineEnv })
  mkdirSync(emptyStore.dir, { recursive: true, mode: 0o700 })
  assert.notEqual(signCLI([failApp.appDir], pristineEnv).status, 0)
  assert.deepEqual(readdirSync(emptyStore.dir), [])

  // Corrupt identity.json must fail and must NOT overwrite or rotate
  const savedIdentity = readFileSync(store1.identity, 'utf8')
  writeFileSync(store1.identity, '{broken-json')
  assert.notEqual(signCLI([failApp.appDir], env1).status, 0)
  assert.equal(readFileSync(store1.identity, 'utf8'), '{broken-json')
  const tamperedIdentity = JSON.parse(savedIdentity)
  tamperedIdentity.sha1 = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  writeFileSync(store1.identity, JSON.stringify(tamperedIdentity))
  assert.notEqual(signCLI([failApp.appDir], env1).status, 0)
  writeFileSync(store1.identity, savedIdentity)

  // Missing keychain while identity.json exists must fail and NOT recreate keychain
  const kcBackup = join(failDir, 'kc.backup')
  writeFileSync(kcBackup, readFileSync(store1.keychain), { mode: 0o600 })
  unlinkSync(store1.keychain)
  assert.notEqual(signCLI([failApp.appDir], env1).status, 0)
  assert.equal(existsSync(store1.keychain), false)
  writeFileSync(store1.keychain, readFileSync(kcBackup), { mode: 0o600 })

  // Missing identity.json while keychain exists must fail and NOT recreate identity.json
  unlinkSync(store1.identity)
  assert.notEqual(signCLI([failApp.appDir], env1).status, 0)
  assert.equal(existsSync(store1.identity), false)
  writeFileSync(store1.identity, savedIdentity, { mode: 0o600 })

  // Wrong keychain password must fail
  const savedSecret = readFileSync(store1.secret, 'utf8')
  writeFileSync(store1.secret, 'wrong-password\n', { mode: 0o600 })
  assert.notEqual(signCLI([failApp.appDir], env1).status, 0)
  writeFileSync(store1.secret, savedSecret, { mode: 0o600 })

  // Loose file/dir permissions must fail
  chmodSync(store1.secret, 0o644)
  assert.notEqual(signCLI([failApp.appDir], env1).status, 0)
  chmodSync(store1.secret, 0o600)
  chmodSync(store1.dir, 0o755)
  assert.notEqual(signCLI([failApp.appDir], env1).status, 0)
  chmodSync(store1.dir, 0o700)

  // Symlinked identity.json must fail
  unlinkSync(store1.identity)
  symlinkSync(kcBackup, store1.identity)
  assert.notEqual(signCLI([failApp.appDir], env1).status, 0)
  unlinkSync(store1.identity)
  writeFileSync(store1.identity, savedIdentity, { mode: 0o600 })

  // Missing Info.plist and invalid CFBundleIdentifier
  const noPlistApp = join(failDir, 'NoPlist.app')
  mkdirSync(join(noPlistApp, 'Contents/MacOS'), { recursive: true })
  assert.notEqual(signCLI([noPlistApp], env1).status, 0)
  const badIdApp = createTestApp(testRoot, join(failDir, 'BadId.app'), { bundleId: 'local.bad"id', versionTag: 'v1' })
  assert.notEqual(signCLI([badIdApp.appDir], env1).status, 0)
  pass('failure scenarios refuse silent rotation, loose permissions, symlinks, and adhoc fallback')

  // 7. Build purity & global keychain immutability
  const buildSource = readFileSync(buildScript, 'utf8')
  assert.doesNotMatch(buildSource, /\bcodesign\b|\/usr\/bin\/security/)
  const realSearchListAfter = mustRun('/usr/bin/security', ['list-keychains']).stdout
  const realIdentitiesAfter = mustRun('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning']).stdout
  assert.equal(realSearchListAfter, realSearchListBefore, 'user keychain search list must not change')
  assert.equal(realIdentitiesAfter, realIdentitiesBefore, 'user codesigning identities must not change')
  pass('build:macos stays pure and real user keychain configuration is untouched')

  console.log(`\n${passed} macOS signing tests passed`)
} finally {
  for (const kc of keychainsToLock) {
    if (existsSync(kc)) run('/usr/bin/security', ['lock-keychain', kc])
  }
  rmSync(testRoot, { recursive: true, force: true })
}
