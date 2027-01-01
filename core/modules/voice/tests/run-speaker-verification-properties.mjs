import assert from 'node:assert/strict'
import { createSpeakerVerifier } from '../speaker-verification.ts'

const policy = Object.freeze({
  modelId: 'synthetic-test-model-v1',
  dimensions: 4,
  minimumSpeechMs: 900,
  maximumClippingRatio: 0.08,
  minimumEnrollmentCosine: 0.98,
  rejectBelowCosine: 0.25,
  matchAtOrAboveCosine: 0.8,
})
const verifier = createSpeakerVerifier(policy)
const utterance = (values, overrides = {}) => ({
  modelId: policy.modelId,
  embedding: new Float32Array(values),
  speechMs: 1200,
  clippingRatio: 0.01,
  ...overrides,
})
const enrollment = values => verifier.enroll(values.map(value => utterance(value)))

function createRng(seed = 0x51A7F1) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const tests = []
const test = (name, run) => tests.push([name, run])

test('policy is explicit, validated, and snapshotted', () => {
  for (const invalid of [
    { ...policy, modelId: '  ' },
    { ...policy, dimensions: 0 },
    { ...policy, minimumSpeechMs: 0 },
    { ...policy, maximumClippingRatio: 1.1 },
    { ...policy, minimumEnrollmentCosine: -1.01 },
    { ...policy, rejectBelowCosine: 0.9, matchAtOrAboveCosine: 0.8 },
    { ...policy, matchAtOrAboveCosine: Number.NaN },
  ]) assert.throws(() => createSpeakerVerifier(invalid), TypeError)

  const mutable = { ...policy }
  const fixed = createSpeakerVerifier(mutable)
  mutable.matchAtOrAboveCosine = 1
  const enrolled = fixed.enroll([1, 2, 3].map(() => utterance([1, 0, 0, 0])))
  assert.equal(enrolled.status, 'enrolled')
  if (enrolled.status === 'enrolled') {
    assert.equal(fixed.verify(enrolled.template, utterance([1, 0, 0, 0])).status, 'match')
  }
})

test('enrollment requires exactly three valid utterances and identifies bad positions', () => {
  assert.deepEqual(verifier.enroll([]), { status: 'retake', positions: [1, 2, 3], reason: 'count', restartRequired: false })
  assert.deepEqual(verifier.enroll([utterance([1, 0, 0, 0])]), { status: 'retake', positions: [2, 3], reason: 'count', restartRequired: false })
  assert.deepEqual(verifier.enroll([utterance([1, 0, 0, 0]), utterance([1, 0, 0, 0])]), {
    status: 'retake', positions: [3], reason: 'count', restartRequired: false,
  })
  assert.deepEqual(verifier.enroll([1, 2, 3, 4].map(() => utterance([1, 0, 0, 0]))), {
    status: 'retake', positions: [], reason: 'count', restartRequired: true,
  })
  const rows = [utterance([1, 0, 0, 0]), utterance([1, 0, 0, 0]), utterance([1, 0, 0, 0])]
  rows[1] = utterance([1, 0, 0, 0], { speechMs: 899 })
  assert.deepEqual(verifier.enroll(rows), { status: 'retake', positions: [2], reason: 'speech', restartRequired: false })
  rows[1] = utterance([1, 0, 0, 0], { clippingRatio: 0.081 })
  assert.deepEqual(verifier.enroll(rows), { status: 'retake', positions: [2], reason: 'clipping', restartRequired: false })
  rows[1] = utterance([1, 0, 0])
  assert.deepEqual(verifier.enroll(rows), { status: 'retake', positions: [2], reason: 'vector', restartRequired: false })
  rows[1] = utterance([1, 0, 0, 0], { modelId: 'different-model' })
  assert.deepEqual(verifier.enroll(rows), { status: 'retake', positions: [2], reason: 'model', restartRequired: false })
})

test('inconsistent enrollment identifies only a uniquely isolated utterance', () => {
  const basis = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]
  for (const outlier of [0, 1, 2]) {
    const rows = [basis[0], basis[0], basis[0]]
    rows[outlier] = basis[1]
    assert.deepEqual(enrollment(rows), {
      status: 'retake', positions: [outlier + 1], reason: 'inconsistent', restartRequired: false,
    })
  }
  assert.deepEqual(enrollment(basis), {
    status: 'retake', positions: [1, 2, 3], reason: 'inconsistent', restartRequired: false,
  })

  const nearVerifier = createSpeakerVerifier({ ...policy, minimumEnrollmentCosine: 0.99 })
  const angles = [0, 5, 10].map(degrees => [Math.cos(degrees * Math.PI / 180), Math.sin(degrees * Math.PI / 180), 0, 0])
  assert.deepEqual(nearVerifier.enroll(angles.map(values => utterance(values))), {
    status: 'retake', positions: [1, 2, 3], reason: 'inconsistent', restartRequired: false,
  })
})

test('template is a normalized immutable copy independent of input arrays', () => {
  const inputs = [
    utterance([10, 0, 0, 0]),
    utterance([0.5, 0, 0, 0]),
    utterance([3, 0, 0, 0]),
  ]
  const enrolled = verifier.enroll(inputs)
  assert.equal(enrolled.status, 'enrolled')
  if (enrolled.status !== 'enrolled') return
  const template = enrolled.template
  inputs[0].embedding.fill(0)
  assert.equal(verifier.verify(template, utterance([1, 0, 0, 0])).status, 'match')
  assert.ok(Object.isFrozen(template))
  assert.ok(Object.isFrozen(template.embedding))
  assert.throws(() => template.embedding[0] = 0)
  assert.ok(Math.abs(Math.hypot(...template.embedding) - 1) < 1e-12)
})

test('verification has reject, uncertain, and match bands; invalid evidence never matches', () => {
  const enrolled = enrollment([[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]])
  assert.equal(enrolled.status, 'enrolled')
  if (enrolled.status !== 'enrolled') return
  const template = enrolled.template
  // Float32 fixtures sit well inside each band to avoid treating rounding as exact threshold equality.
  const belowReject = verifier.verify(template, utterance([1, Math.sqrt(24), 0, 0]))
  assert.equal(belowReject.status, 'reject')
  if (belowReject.status === 'reject') assert.ok((belowReject.score ?? 1) < policy.rejectBelowCosine)
  assert.equal(verifier.verify(template, utterance([1, Math.sqrt(3), 0, 0])).status, 'uncertain')
  const aboveMatch = verifier.verify(template, utterance([15, 8, 0, 0]))
  assert.equal(aboveMatch.status, 'match')
  if (aboveMatch.status === 'match') assert.ok(aboveMatch.score > policy.matchAtOrAboveCosine)
  assert.equal(verifier.verify(template, utterance([1, 0, 0, 0])).status, 'match')
  for (const bad of [
    utterance([0, 0, 0, 0]),
    utterance([Number.NaN, 1, 0, 0]),
    utterance([1, 0, 0, 0], { modelId: 'wrong' }),
    utterance([1, 0, 0, 0], { speechMs: 0 }),
    utterance([1, 0, 0, 0], { clippingRatio: Number.NaN }),
    utterance([1, 0, 0]),
  ]) assert.notEqual(verifier.verify(template, bad).status, 'match')
  assert.notEqual(verifier.verify(null, utterance([1, 0, 0, 0])).status, 'match')
  assert.notEqual(verifier.verify(template, null).status, 'match')
})

test('positive scaling and enrollment sequence preserve template and cosine decisions', () => {
  const near = [[1, 0.01, 0, 0], [1, -0.01, 0, 0], [1, 0, 0.02, 0]]
  const permutations = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
  const reference = enrollment(near)
  assert.equal(reference.status, 'enrolled')
  if (reference.status === 'enrolled') {
    for (const order of permutations) {
      const result = enrollment(order.map(index => near[index]))
      assert.equal(result.status, 'enrolled')
      if (result.status === 'enrolled') {
        assert.ok(Math.abs(verifier.verify(reference.template, utterance([1, 0, 0, 0])).score
          - verifier.verify(result.template, utterance([1, 0, 0, 0])).score) < 1e-12)
      }
    }
  }

  const rng = createRng()
  for (let iteration = 0; iteration < 1200; iteration++) {
    const left = Float32Array.from({ length: 4 }, () => rng() * 2 - 1)
    const right = Float32Array.from({ length: 4 }, () => rng() * 2 - 1)
    const scaleLeft = 10 ** (rng() * 60 - 30)
    const scaleRight = 10 ** (rng() * 60 - 30)
    const base = verifier.enroll([left, left, left].map(values => utterance(values)))
    const scaled = verifier.enroll([
      utterance(Float32Array.from(left, value => value * scaleLeft)),
      utterance(Float32Array.from(left, value => value * scaleRight)),
      utterance(left),
    ])
    assert.equal(base.status, 'enrolled')
    assert.equal(scaled.status, 'enrolled')
    if (base.status === 'enrolled' && scaled.status === 'enrolled') {
      const a = verifier.verify(base.template, utterance(right))
      const b = verifier.verify(scaled.template, utterance(right))
      assert.equal(a.status, b.status)
      if (a.status !== 'reject' && b.status !== 'reject') assert.ok(Math.abs(a.score - b.score) < 1e-6)
    }
  }
})

test('cosine remains finite across large finite magnitudes', () => {
  const huge = utterance([3e30, 4e30, 0, 0])
  const small = utterance([3e-30, 4e-30, 0, 0])
  const enrolled = verifier.enroll([huge, small, utterance([3, 4, 0, 0])])
  assert.equal(enrolled.status, 'enrolled')
  if (enrolled.status === 'enrolled') {
    const result = verifier.verify(enrolled.template, huge)
    assert.equal(result.status, 'match')
    if (result.status !== 'reject') assert.ok(Number.isFinite(result.score))
  }
})

let failures = 0
for (const [name, run] of tests) {
  try {
    run()
    console.log(`ok ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}
if (failures > 0) {
  console.error(`speaker verification: ${tests.length - failures}/${tests.length} passed`)
  process.exitCode = 1
} else {
  console.log(`speaker verification: ${tests.length}/${tests.length} passed`)
}
