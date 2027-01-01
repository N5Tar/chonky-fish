import { cosineSimilarity, hasFiniteNonZeroVector, normalizedMeanVector } from './algorithms/speaker-similarity.ts'

export interface SpeakerVerificationPolicy {
  readonly modelId: string
  readonly dimensions: number
  readonly minimumSpeechMs: number
  readonly maximumClippingRatio: number
  readonly minimumEnrollmentCosine: number
  readonly rejectBelowCosine: number
  readonly matchAtOrAboveCosine: number
}

export interface SpeakerUtterance {
  readonly modelId: string
  readonly embedding: Float32Array
  readonly speechMs: number
  readonly clippingRatio: number
}

export interface SpeakerTemplate {
  readonly modelId: string
  readonly embedding: readonly number[]
}

export type EnrollmentResult =
  | { readonly status: 'enrolled'; readonly template: SpeakerTemplate }
  | {
    readonly status: 'retake'
    readonly positions: readonly number[]
    readonly reason: EnrollmentFailure
    readonly restartRequired: boolean
  }

type UtteranceFailure = 'model' | 'vector' | 'speech' | 'clipping'
export type EnrollmentFailure = 'count' | 'inconsistent' | UtteranceFailure
export type VerificationResult =
  | { readonly status: 'match'; readonly score: number }
  | { readonly status: 'uncertain'; readonly score: number }
  | { readonly status: 'reject'; readonly score: number | null; readonly reason: VerificationFailure }
export type VerificationFailure = UtteranceFailure | 'template' | 'below-threshold'

export interface SpeakerVerifier {
  enroll(utterances: readonly SpeakerUtterance[]): EnrollmentResult
  verify(template: SpeakerTemplate, utterance: SpeakerUtterance): VerificationResult
}

function validPolicy(value: unknown): value is SpeakerVerificationPolicy {
  if (typeof value !== 'object' || value === null) return false
  const policy = value as Partial<SpeakerVerificationPolicy>
  return typeof policy.modelId === 'string'
    && policy.modelId.trim().length > 0
    && Number.isSafeInteger(policy.dimensions)
    && policy.dimensions! > 0
    && Number.isFinite(policy.minimumSpeechMs)
    && policy.minimumSpeechMs! > 0
    && Number.isFinite(policy.maximumClippingRatio)
    && policy.maximumClippingRatio! >= 0
    && policy.maximumClippingRatio! <= 1
    && Number.isFinite(policy.minimumEnrollmentCosine)
    && policy.minimumEnrollmentCosine! >= -1
    && policy.minimumEnrollmentCosine! <= 1
    && Number.isFinite(policy.rejectBelowCosine)
    && policy.rejectBelowCosine! >= -1
    && policy.rejectBelowCosine! <= 1
    && Number.isFinite(policy.matchAtOrAboveCosine)
    && policy.matchAtOrAboveCosine! >= -1
    && policy.matchAtOrAboveCosine! <= 1
    && policy.rejectBelowCosine! < policy.matchAtOrAboveCosine!
}

function utteranceFailure(policy: SpeakerVerificationPolicy, utterance: SpeakerUtterance): UtteranceFailure | null {
  if (utterance.modelId !== policy.modelId) return 'model'
  if (!(utterance.embedding instanceof Float32Array)
    || utterance.embedding.length !== policy.dimensions
    || !hasFiniteNonZeroVector(utterance.embedding)) return 'vector'
  if (!Number.isFinite(utterance.speechMs) || utterance.speechMs < policy.minimumSpeechMs) return 'speech'
  if (!Number.isFinite(utterance.clippingRatio)
    || utterance.clippingRatio < 0
    || utterance.clippingRatio > policy.maximumClippingRatio) return 'clipping'
  return null
}

function asUtterance(value: unknown): value is SpeakerUtterance {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Partial<SpeakerUtterance>
  return typeof item.modelId === 'string'
    && item.embedding instanceof Float32Array
    && typeof item.speechMs === 'number'
    && typeof item.clippingRatio === 'number'
}

export function createSpeakerVerifier(policy: SpeakerVerificationPolicy): SpeakerVerifier {
  if (!validPolicy(policy)) throw new TypeError('Invalid speaker verification policy')
  const rules = Object.freeze({ ...policy })

  const enroll = (utterances: readonly SpeakerUtterance[]): EnrollmentResult => {
    if (!Array.isArray(utterances) || utterances.length !== 3) {
      const received = Array.isArray(utterances) ? utterances.length : 0
      const count = Math.min(3, received)
      const positions = Object.freeze(received > 3
        ? []
        : Array.from({ length: 3 - count }, (_, index) => count + index + 1))
      return { status: 'retake', positions, reason: 'count', restartRequired: received > 3 }
    }

    const invalidPositions: number[] = []
    let reason: EnrollmentFailure = 'vector'
    for (let i = 0; i < 3; i++) {
      const utterance: unknown = utterances[i]
      if (!asUtterance(utterance)) {
        invalidPositions.push(i + 1)
        reason = 'vector'
        continue
      }
      const failure = utteranceFailure(rules, utterance)
      if (failure !== null) {
        invalidPositions.push(i + 1)
        reason = failure
      }
    }
    if (invalidPositions.length > 0) {
      return { status: 'retake', positions: Object.freeze(invalidPositions), reason, restartRequired: false }
    }

    const first = utterances[0].embedding
    const second = utterances[1].embedding
    const third = utterances[2].embedding
    const pair01 = cosineSimilarity(first, second)
    const pair02 = cosineSimilarity(first, third)
    const pair12 = cosineSimilarity(second, third)
    const pair01Matches = pair01 !== null && pair01 >= rules.minimumEnrollmentCosine
    const pair02Matches = pair02 !== null && pair02 >= rules.minimumEnrollmentCosine
    const pair12Matches = pair12 !== null && pair12 >= rules.minimumEnrollmentCosine
    if (!pair01Matches || !pair02Matches || !pair12Matches) {
      const positions = pair01Matches && !pair02Matches && !pair12Matches ? [3]
        : pair02Matches && !pair01Matches && !pair12Matches ? [2]
          : pair12Matches && !pair01Matches && !pair02Matches ? [1]
            : [1, 2, 3]
      return { status: 'retake', positions: Object.freeze(positions), reason: 'inconsistent', restartRequired: false }
    }

    const normalized = normalizedMeanVector([first, second, third])
    if (normalized === null) {
      return { status: 'retake', positions: Object.freeze([1, 2, 3]), reason: 'inconsistent', restartRequired: false }
    }
    return {
      status: 'enrolled',
      template: Object.freeze({ modelId: rules.modelId, embedding: Object.freeze(normalized) }),
    }
  }

  const verify = (template: SpeakerTemplate, utterance: SpeakerUtterance): VerificationResult => {
    if (typeof template !== 'object' || template === null
      || template.modelId !== rules.modelId
      || !Array.isArray(template.embedding)
      || template.embedding.length !== rules.dimensions) {
      return { status: 'reject', score: null, reason: 'template' }
    }
    if (!asUtterance(utterance)) return { status: 'reject', score: null, reason: 'vector' }
    const failure = utteranceFailure(rules, utterance)
    if (failure !== null) return { status: 'reject', score: null, reason: failure }
    const score = cosineSimilarity(template.embedding, utterance.embedding)
    if (score === null) return { status: 'reject', score: null, reason: 'vector' }
    if (score < rules.rejectBelowCosine) return { status: 'reject', score, reason: 'below-threshold' }
    if (score >= rules.matchAtOrAboveCosine) return { status: 'match', score }
    return { status: 'uncertain', score }
  }

  return Object.freeze({ enroll, verify })
}
