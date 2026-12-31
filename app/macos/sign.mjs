/**
 * Reusable macOS code signing command for ChonkyFish local builds.
 *
 * Uses a dedicated isolated keychain + non-extractable self-signed code-signing
 * certificate under `<homeRoot>/desktop/macos-signing/` by default so rebuilds
 * keep a stable certificate-pinned designated requirement without modifying
 * user keychains, keychain search lists, or system trust settings.
 * Explicit official identities (Developer ID / Apple Development) are supported
 * via `--identity` or `CHONKYFISH_MACOS_SIGN_IDENTITY`.
 */
import { spawnSync } from 'node:child_process'
import { X509Certificate, createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DESKTOP } from '../../core/contracts/spec.ts'
import { createResources } from '../shared/resources/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const signerSource = join(here, 'Sources/CodeSign/main.m')
const defaultSignerCache = join(here, '.build-cache')
const defaultCertName = 'ChonkyFish Local Code Signing'
const {
  keychain: keychainFileName, identity: identityFileName, secret: secretFileName, helper: helperFileName,
  version: identityVersion, directory: signingDirectory,
} = DESKTOP.macosSigning
const nestedBundleExts = new Set(['.framework', '.app', '.xpc', '.appex'])
const binaryContainerDirs = new Set(['Frameworks', 'PlugIns', 'Library', 'Helpers'])
const machOMagics = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca])

function fail(message) {
  throw new Error(message)
}

function runTool(cmd, args, { input, env, allowFailure = false } = {}) {
  const result = spawnSync(cmd, args, {
    input,
    env,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (!allowFailure && result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim()
    fail(`${basename(cmd)} 执行失败（exit ${result.status}）${detail ? '：' + detail : ''}`)
  }
  return result
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content, { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, filePath)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

function normalizeHex(value) {
  return String(value || '').replaceAll(':', '').trim().toUpperCase()
}

function isHexOfLength(value, length) {
  return typeof value === 'string' && value.length === length && /^[0-9A-Fa-f]+$/.test(value)
}

function validateCertName(name) {
  if (typeof name !== 'string' || !name.trim() || /[\r\n\0]/.test(name)) {
    fail(`签名证书名称无效：${JSON.stringify(name)}`)
  }
  return name.trim()
}

export function validateBundleId(bundleId) {
  if (typeof bundleId !== 'string' || !bundleId.length || !/^[A-Za-z0-9._-]+$/.test(bundleId)) {
    fail(`CFBundleIdentifier 无效：${JSON.stringify(bundleId)}`)
  }
  return bundleId
}

export function validateDesignatedRequirement(dr, { bundleId, expectedSha1 } = {}) {
  if (typeof dr !== 'string' || !dr.trim()) {
    fail('Designated requirement 为空，拒绝不安全的签名结果')
  }
  const text = dr.trim()
  if (text.startsWith('#')) {
    fail(`应用仅为临时/adhoc requirement，缺少稳定 designated requirement：${text}`)
  }
  if (/\bcdhash\b/i.test(text)) {
    fail(`Designated requirement 绑定了 cdhash，跨版本无法保持授权：${text}`)
  }
  validateBundleId(bundleId)
  if (!text.includes(`identifier "${bundleId}"`)) {
    fail(`Designated requirement 未绑定 bundle identifier "${bundleId}"：${text}`)
  }
  if (expectedSha1) {
    if (!isHexOfLength(expectedSha1, 40)) {
      fail(`expectedSha1 无效：${expectedSha1}`)
    }
    const needle = `certificate leaf = H"${expectedSha1.toLowerCase()}"`
    if (!text.toLowerCase().includes(needle.toLowerCase())) {
      fail(`Designated requirement 未绑定预期证书指纹 ${expectedSha1}：${text}`)
    }
  } else {
    const hasCertConstraint = /\bcertificate\b/i.test(text) || /\banchor\s+apple\b/i.test(text)
    if (!hasCertConstraint) {
      fail(`Designated requirement 缺少证书或 Apple 信任锚约束（不能仅绑定 identifier）：${text}`)
    }
  }
  return text
}

export function assertPrivateOwner(targetPath, kind, label = targetPath) {
  let stat
  try {
    stat = lstatSync(targetPath)
  } catch (error) {
    fail(`无法访问${label}：${error.message}`)
  }
  if (stat.isSymbolicLink()) {
    fail(`${label} 不能是符号链接：${targetPath}`)
  }
  if (kind === 'dir' ? !stat.isDirectory() : !stat.isFile()) {
    fail(`${label} 类型异常（期望 ${kind === 'dir' ? '目录' : '普通文件'}）：${targetPath}`)
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    fail(`${label} 所有者不是当前用户：${targetPath}`)
  }
  if ((stat.mode & 0o077) !== 0) {
    fail(`${label} 权限过于宽松（要求无组/其他用户权限，当前 ${(stat.mode & 0o777).toString(8)}）：${targetPath}`)
  }
  return stat
}

export function resolveSigningStore({ homeRoot, env = process.env } = {}) {
  const { homeRoot: productRoot } = createResources({ homeRoot, env })
  const dir = join(productRoot, DESKTOP.dataDir, signingDirectory)
  return {
    productRoot,
    dir,
    identity: join(dir, identityFileName),
    keychain: join(dir, keychainFileName),
    secret: join(dir, secretFileName),
    helper: join(dir, helperFileName),
  }
}

export function ensureSignerBinary(cacheDir = defaultSignerCache) {
  const source = readFileSync(signerSource)
  const hash = createHash('sha256').update(source).digest('hex')
  const binaryPath = join(cacheDir, helperFileName)
  const stampPath = `${binaryPath}.sha256`
  if (existsSync(binaryPath) && existsSync(stampPath)) {
    const cachedHash = readFileSync(stampPath, 'utf8').trim()
    const stat = lstatSync(binaryPath)
    if (cachedHash === hash && stat.isFile() && !stat.isSymbolicLink()) {
      return binaryPath
    }
  }
  mkdirSync(cacheDir, { recursive: true })
  const tmpBin = `${binaryPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    runTool('/usr/bin/clang', [
      '-fobjc-arc',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-mmacosx-version-min=14.0',
      '-framework', 'Foundation',
      '-framework', 'Security',
      '-o', tmpBin,
      signerSource,
    ])
    chmodSync(tmpBin, 0o700)
    renameSync(tmpBin, binaryPath)
    writeFileAtomic(stampPath, `${hash}\n`, 0o600)
    return binaryPath
  } catch (error) {
    rmSync(tmpBin, { force: true })
    throw error
  }
}

export function readBundleInfo(appPath) {
  if (!appPath || typeof appPath !== 'string') fail('缺少 .app 路径参数')
  let appStat
  try {
    appStat = statSync(appPath)
  } catch {
    fail(`目标应用不存在：${appPath}`)
  }
  if (!appStat.isDirectory()) fail(`目标路径不是应用目录：${appPath}`)
  const realApp = realpathSync(appPath)
  const plistPath = join(realApp, 'Contents', 'Info.plist')
  let plistStat
  try {
    plistStat = lstatSync(plistPath)
  } catch {
    fail(`缺少 Info.plist：${plistPath}`)
  }
  if (!plistStat.isFile() || plistStat.isSymbolicLink()) {
    fail(`Info.plist 必须是普通文件：${plistPath}`)
  }
  const plistJson = runTool('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath]).stdout
  let plist
  try {
    plist = JSON.parse(plistJson)
  } catch {
    fail(`无法解析 Info.plist：${plistPath}`)
  }
  const bundleId = validateBundleId(plist?.CFBundleIdentifier)
  const executable = plist?.CFBundleExecutable
  if (typeof executable !== 'string' || !executable || executable.includes('/') || executable === '.' || executable === '..') {
    fail(`CFBundleExecutable 无效：${JSON.stringify(executable)}`)
  }
  const mainExecPath = join(realApp, 'Contents', 'MacOS', executable)
  let execStat
  try {
    execStat = lstatSync(mainExecPath)
  } catch {
    fail(`缺少主可执行文件：${mainExecPath}`)
  }
  if (!execStat.isFile() || execStat.isSymbolicLink()) {
    fail(`主可执行文件必须是普通文件：${mainExecPath}`)
  }
  return { appPath: realApp, bundleId, executable, mainExecPath }
}

function isMachOFile(filePath) {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(4)
    const read = readSync(fd, buf, 0, 4, 0)
    if (read < 4) return false
    return machOMagics.has(buf.readUInt32BE(0))
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function collectSignTargets(appPath, mainExecutable) {
  const realApp = realpathSync(appPath)
  const contentsDir = join(realApp, 'Contents')
  const nested = []

  function walk(dir, topSection) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '_CodeSignature') continue
      const fullPath = join(dir, entry.name)
      const stat = lstatSync(fullPath)
      if (stat.isSymbolicLink()) continue

      const section = topSection ?? entry.name
      if (stat.isDirectory()) {
        walk(fullPath, section)
        if (nestedBundleExts.has(extname(entry.name))) {
          nested.push({ path: fullPath, isBundleRoot: false })
        }
        continue
      }
      if (!stat.isFile()) continue

      if (section === 'MacOS') {
        const rel = relative(join(contentsDir, 'MacOS'), fullPath)
        if (rel === mainExecutable) continue
        nested.push({ path: fullPath, isBundleRoot: false })
      } else if (binaryContainerDirs.has(section)) {
        const ext = extname(entry.name)
        const isLib = ext === '.dylib' || ext === '.so'
        const isExec = (stat.mode & 0o111) !== 0
        if (isLib || isExec || isMachOFile(fullPath)) {
          nested.push({ path: fullPath, isBundleRoot: false })
        }
      }
    }
  }

  walk(contentsDir, null)
  const depth = item => item.path.split(sep).length
  nested.sort((a, b) => depth(b) - depth(a) || a.path.localeCompare(b.path))
  return [...nested, { path: realApp, isBundleRoot: true }]
}

function lstatExists(filePath) {
  try {
    lstatSync(filePath)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function readManagedIdentity(store) {
  assertPrivateOwner(store.dir, 'dir', '本地签名目录')
  assertPrivateOwner(store.identity, 'file', '本地签名身份清单')
  assertPrivateOwner(store.keychain, 'file', '本地签名钥匙串')
  assertPrivateOwner(store.secret, 'file', '本地签名钥匙串密钥')
  assertPrivateOwner(store.helper, 'file', '本地签名辅助工具')

  let meta
  try {
    meta = JSON.parse(readFileSync(store.identity, 'utf8'))
  } catch {
    fail(`本地签名身份清单已损坏，拒绝自动重建或回退 adhoc：${store.identity}`)
  }
  if (
    meta?.version !== identityVersion ||
    !isHexOfLength(meta?.sha1, 40) ||
    !isHexOfLength(meta?.sha256, 64) ||
    typeof meta?.commonName !== 'string' ||
    !meta.commonName.trim() ||
    meta?.keychain !== keychainFileName
  ) {
    fail(`本地签名身份清单字段无效，拒绝自动重建或回退 adhoc：${store.identity}`)
  }
  const notBefore = Date.parse(meta.notBefore)
  const notAfter = Date.parse(meta.notAfter)
  const now = Date.now()
  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter)) {
    fail(`本地签名身份清单有效期无效：${store.identity}`)
  }
  if (now < notBefore || now >= notAfter) {
    fail(`本地签名证书已过期或尚未生效（${meta.notBefore} ~ ${meta.notAfter}），拒绝自动换证或回退 adhoc`)
  }
  const password = readFileSync(store.secret, 'utf8').trim()
  if (!password) {
    fail(`本地签名钥匙串密钥为空，拒绝自动重建或回退 adhoc：${store.secret}`)
  }
  return {
    keychain: realpathSync(store.keychain),
    password,
    sha1: meta.sha1.toUpperCase(),
    sha256: meta.sha256.toUpperCase(),
    commonName: meta.commonName,
    helperPath: realpathSync(store.helper),
    created: false,
  }
}

export function ensureManagedLocalIdentity({ store, certName = defaultCertName, noCreate = false } = {}) {
  const safeCertName = validateCertName(certName)
  if (lstatExists(store.dir)) return readManagedIdentity(store)
  if (noCreate) fail(`未初始化本地签名证书，且指定了 --no-create：${store.dir}`)

  const cachedHelper = ensureSignerBinary()
  mkdirSync(dirname(store.dir), { recursive: true, mode: 0o700 })
  // Only one installer can create the store. Never overwrite a concurrent installer's identity.
  mkdirSync(store.dir, { mode: 0o700 })
  let stage
  const createdPaths = []
  try {
    stage = mkdtempSync(join(tmpdir(), 'cf-macos-sign-'))
    chmodSync(stage, 0o700)
    copyFileSync(cachedHelper, store.helper)
    chmodSync(store.helper, 0o700)
    createdPaths.push(store.helper)
    const realHelper = realpathSync(store.helper)

    const cnfPath = join(stage, 'cert.cnf')
    const keyPath = join(stage, 'key.pem')
    const certPath = join(stage, 'cert.pem')
    const p12Path = join(stage, 'identity.p12')
    const p12PassPath = join(stage, 'p12.pass')
    const stageKc = join(stage, keychainFileName)

    writeFileSync(cnfPath, [
      '[ req ]',
      'distinguished_name = dn',
      'x509_extensions = v3_codesign',
      'prompt = no',
      '',
      '[ dn ]',
      `CN = ${safeCertName}`,
      '',
      '[ v3_codesign ]',
      'basicConstraints = critical, CA:FALSE',
      'keyUsage = critical, digitalSignature',
      'extendedKeyUsage = critical, codeSigning',
      'subjectKeyIdentifier = hash',
      '',
    ].join('\n'), { mode: 0o600 })

    writeFileSync(keyPath, '', { mode: 0o600 })
    runTool('/usr/bin/openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
      '-config', cnfPath,
      '-keyout', keyPath,
      '-out', certPath,
    ])
    chmodSync(keyPath, 0o600)
    chmodSync(certPath, 0o600)

    const certPem = readFileSync(certPath, 'utf8')
    const cert = new X509Certificate(certPem)
    const sha1 = normalizeHex(cert.fingerprint)
    const sha256 = normalizeHex(cert.fingerprint256)
    if (!isHexOfLength(sha1, 40) || !isHexOfLength(sha256, 64)) {
      fail('无法解析新生成证书的 SHA-1 / SHA-256 指纹')
    }

    const p12Pass = randomBytes(32).toString('hex')
    writeFileSync(p12PassPath, p12Pass, { mode: 0o600 })
    writeFileSync(p12Path, '', { mode: 0o600 })
    runTool('/usr/bin/openssl', [
      'pkcs12', '-export',
      '-out', p12Path,
      '-name', safeCertName,
      '-inkey', keyPath,
      '-in', certPath,
      '-passout', `file:${p12PassPath}`,
    ])
    chmodSync(p12Path, 0o600)

    const kcPass = randomBytes(32).toString('hex')
    runTool('/usr/bin/security', ['create-keychain', '-p', kcPass, stageKc])
    chmodSync(stageKc, 0o600)
    runTool('/usr/bin/security', ['set-keychain-settings', stageKc])
    runTool('/usr/bin/security', ['unlock-keychain', '-p', kcPass, stageKc])
    runTool('/usr/bin/security', [
      'import', p12Path,
      '-k', stageKc,
      '-P', p12Pass,
      '-f', 'pkcs12',
      '-x',
      '-T', realHelper,
      '-T', '/usr/bin/codesign',
    ])
    runTool('/usr/bin/security', [
      'set-key-partition-list',
      '-S', 'apple-tool:,apple:,codesign:',
      '-s',
      '-k', kcPass,
      stageKc,
    ])
    runTool('/usr/bin/security', ['lock-keychain', stageKc])

    const tmpKc = `${store.keychain}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    copyFileSync(stageKc, tmpKc)
    chmodSync(tmpKc, 0o600)
    renameSync(tmpKc, store.keychain)
    createdPaths.push(store.keychain)

    writeFileAtomic(store.secret, `${kcPass}\n`, 0o600)
    createdPaths.push(store.secret)

    const meta = {
      version: identityVersion,
      commonName: safeCertName,
      sha1,
      sha256,
      keychain: keychainFileName,
      notBefore: new Date(cert.validFrom).toISOString(),
      notAfter: new Date(cert.validTo).toISOString(),
    }
    writeFileAtomic(store.identity, JSON.stringify(meta, null, 2) + '\n', 0o600)
    createdPaths.push(store.identity)

    return {
      keychain: realpathSync(store.keychain),
      password: kcPass,
      sha1,
      sha256,
      commonName: safeCertName,
      helperPath: realHelper,
      created: true,
    }
  } catch (error) {
    for (const file of createdPaths.reverse()) {
      rmSync(file, { force: true })
    }
    // Only remove an empty directory created by this attempt.
    if (!readdirSync(store.dir).length) rmdirSync(store.dir)
    throw error
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true })
  }
}

function listUserSearchKeychains() {
  const result = runTool('/usr/bin/security', ['list-keychains'])
  const paths = []
  for (const line of result.stdout.split('\n')) {
    const match = line.match(/"([^"]+)"/)
    if (!match) continue
    try {
      paths.push(realpathSync(match[1]))
    } catch {
      paths.push(match[1])
    }
  }
  return new Set(paths)
}

function runNativeHelper(helperPath, payload) {
  const result = runTool(helperPath, [], {
    input: JSON.stringify(payload),
  })
  let parsed
  try {
    parsed = JSON.parse(result.stdout.trim())
  } catch {
    fail(`签名辅助工具输出无效：${result.stdout.trim()}`)
  }
  if (!parsed?.ok) {
    fail(`签名辅助工具未返回成功状态：${result.stdout.trim()}`)
  }
  return parsed
}

function signWithCodesignCLI(targets, identity, keychain) {
  const baseArgs = ['--force', '--sign', identity]
  if (keychain) baseArgs.push('--keychain', keychain)
  for (const target of targets) {
    runTool('/usr/bin/codesign', [...baseArgs, target.path])
  }
}

function signWithExplicitIdentity({ identity, keychain, keychainPasswordFile, bundleId, targets }) {
  if (!identity || typeof identity !== 'string' || !identity.trim()) {
    fail('显式签名身份为空')
  }
  const trimmed = identity.trim()
  if (trimmed === '-') {
    fail('禁止使用 adhoc 签名（"-"）')
  }
  if (!keychain) {
    signWithCodesignCLI(targets, trimmed, null)
    return {
      mode: 'explicit-codesign',
      identity: trimmed,
      expectedSha1: isHexOfLength(trimmed, 40) ? trimmed.toUpperCase() : null,
      signed: targets.length,
    }
  }
  if (!existsSync(keychain) || !statSync(keychain).isFile()) {
    fail(`指定钥匙串不存在或不是普通文件：${keychain}`)
  }
  const realKc = realpathSync(keychain)
  const searchList = listUserSearchKeychains()
  if (searchList.has(realKc) && !keychainPasswordFile) {
    signWithCodesignCLI(targets, trimmed, realKc)
    return {
      mode: 'explicit-codesign',
      identity: trimmed,
      keychain: realKc,
      expectedSha1: isHexOfLength(trimmed, 40) ? trimmed.toUpperCase() : null,
      signed: targets.length,
    }
  }
  let password
  if (keychainPasswordFile) {
    assertPrivateOwner(keychainPasswordFile, 'file', '钥匙串密码文件')
    password = readFileSync(keychainPasswordFile, 'utf8').replace(/\r?\n$/, '')
  }
  const helperPath = ensureSignerBinary()
  const signed = runNativeHelper(helperPath, {
    keychain: realKc,
    password,
    identity: trimmed,
    bundleId,
    targets,
  })
  return {
    mode: 'explicit-isolated-keychain',
    identity: trimmed,
    keychain: realKc,
    sha1: signed.sha1,
    sha256: signed.sha256,
    commonName: signed.commonName,
    expectedSha1: signed.sha1,
    signed: signed.signed,
  }
}

export function verifySignedBundle(appPath, { bundleId, expectedSha1 } = {}) {
  runTool('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath])
  const drResult = runTool('/usr/bin/codesign', ['-d', '-r', '-', appPath])
  const drMatch = drResult.stdout.match(/^designated => (.+)$/m)
  const rawDr = drMatch ? drMatch[1].trim() : ''
  const designatedRequirement = validateDesignatedRequirement(rawDr, { bundleId, expectedSha1 })
  runTool('/usr/bin/codesign', ['--verify', '--strict', `-R=${designatedRequirement}`, appPath])
  return { designatedRequirement }
}

export function signAppBundle(options = {}) {
  const {
    appPath,
    identity = options.env?.CHONKYFISH_MACOS_SIGN_IDENTITY ?? process.env.CHONKYFISH_MACOS_SIGN_IDENTITY,
    keychain = options.env?.CHONKYFISH_MACOS_SIGN_KEYCHAIN ?? process.env.CHONKYFISH_MACOS_SIGN_KEYCHAIN,
    keychainPasswordFile = options.env?.CHONKYFISH_MACOS_SIGN_KEYCHAIN_PASSWORD_FILE ?? process.env.CHONKYFISH_MACOS_SIGN_KEYCHAIN_PASSWORD_FILE,
    homeRoot,
    env = process.env,
    certName = defaultCertName,
    noCreate = false,
  } = options

  const bundle = readBundleInfo(appPath)
  const targets = collectSignTargets(bundle.appPath, bundle.executable)

  let summary
  if (identity !== undefined && identity !== '') {
    summary = signWithExplicitIdentity({
      identity,
      keychain,
      keychainPasswordFile,
      bundleId: bundle.bundleId,
      targets,
    })
  } else {
    if (keychain || keychainPasswordFile) {
      fail('指定 --keychain 或 --keychain-password-file 时必须同时提供 --identity')
    }
    const store = resolveSigningStore({ homeRoot, env })
    const local = ensureManagedLocalIdentity({ store, certName, noCreate })
    const signed = runNativeHelper(local.helperPath, {
      keychain: local.keychain,
      password: local.password,
      sha1: local.sha1,
      sha256: local.sha256,
      bundleId: bundle.bundleId,
      targets,
    })
    summary = {
      mode: 'managed-local',
      created: local.created,
      keychain: local.keychain,
      sha1: signed.sha1,
      sha256: signed.sha256,
      commonName: signed.commonName,
      expectedSha1: local.sha1,
      signed: signed.signed,
    }
  }

  const verified = verifySignedBundle(bundle.appPath, {
    bundleId: bundle.bundleId,
    expectedSha1: summary.expectedSha1,
  })
  return {
    ok: true,
    appPath: bundle.appPath,
    bundleId: bundle.bundleId,
    mode: summary.mode,
    created: Boolean(summary.created),
    sha1: summary.sha1 ?? null,
    sha256: summary.sha256 ?? null,
    commonName: summary.commonName ?? null,
    keychain: summary.keychain ?? null,
    identity: summary.identity ?? summary.commonName ?? null,
    signed: summary.signed,
    designatedRequirement: verified.designatedRequirement,
  }
}

function usage() {
  return [
    '用法：node app/macos/sign.mjs [选项] <app-path>',
    '',
    `默认创建/复用隔离本地钥匙串与自签代码签名证书（位于 <homeRoot>/${DESKTOP.dataDir}/${signingDirectory}/），`,
    '不修改用户全局钥匙串搜索列表或系统信任设置。签名失败时直接报错，不回退 adhoc。',
    '',
    '选项：',
    '  --identity <id>                 显式指定正式签名身份（env: CHONKYFISH_MACOS_SIGN_IDENTITY）',
    '  --keychain <path>               显式身份所在钥匙串（env: CHONKYFISH_MACOS_SIGN_KEYCHAIN）',
    '  --keychain-password-file <path> 隔离钥匙串密码文件（0600，env: CHONKYFISH_MACOS_SIGN_KEYCHAIN_PASSWORD_FILE）',
    '  --home-root <path>              产品根（默认按 CHONKYFISH_DESKTOP_HOME 或 ~/.chonkyfish 解析）',
    '  --cert-name <name>              本地自签证书 CN（默认：ChonkyFish Local Code Signing）',
    '  --no-create                     仅复用已有本地签名身份，缺失时直接失败',
    '  --json                          输出单行 JSON 结果',
    '  -h, --help                      显示帮助',
  ].join('\n')
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      identity: { type: 'string' },
      keychain: { type: 'string' },
      'keychain-password-file': { type: 'string' },
      'home-root': { type: 'string' },
      'cert-name': { type: 'string' },
      'no-create': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (values.help) {
    console.log(usage())
    return
  }
  if (process.platform !== 'darwin') {
    fail('app/macos/sign.mjs 仅支持在 macOS 上运行')
  }
  if (positionals.length !== 1) {
    fail('请指定恰好一个 .app 路径\n\n' + usage())
  }
  const result = signAppBundle({
    appPath: positionals[0],
    identity: values.identity,
    keychain: values.keychain,
    keychainPasswordFile: values['keychain-password-file'],
    homeRoot: values['home-root'],
    certName: values['cert-name'],
    noCreate: values['no-create'],
  })
  if (values.json) {
    console.log(JSON.stringify(result))
  } else {
    const action = result.mode === 'managed-local' ? (result.created ? '已创建并签名' : '已复用签名') : '已使用显式身份签名'
    console.log(`${action}：${result.appPath}（${result.bundleId}，DR：${result.designatedRequirement}）`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(`macOS 签名失败：${error.message}`)
    process.exitCode = 1
  }
}
