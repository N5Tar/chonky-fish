/** Stable cosine operations for finite, non-empty numeric vectors. */
export function cosineSimilarity(left: ArrayLike<number>, right: ArrayLike<number>): number | null {
  if (left.length === 0 || left.length !== right.length) return null

  let leftScale = 0
  let rightScale = 0
  for (let i = 0; i < left.length; i++) {
    const a = left[i]
    const b = right[i]
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null
    leftScale = Math.max(leftScale, Math.abs(a))
    rightScale = Math.max(rightScale, Math.abs(b))
  }
  if (leftScale === 0 || rightScale === 0) return null

  let dot = 0
  let dotCorrection = 0
  let leftSquares = 0
  let leftCorrection = 0
  let rightSquares = 0
  let rightCorrection = 0
  for (let i = 0; i < left.length; i++) {
    const a = left[i] / leftScale
    const b = right[i] / rightScale

    const dotTerm = a * b - dotCorrection
    const nextDot = dot + dotTerm
    dotCorrection = (nextDot - dot) - dotTerm
    dot = nextDot

    const leftTerm = a * a - leftCorrection
    const nextLeftSquares = leftSquares + leftTerm
    leftCorrection = (nextLeftSquares - leftSquares) - leftTerm
    leftSquares = nextLeftSquares

    const rightTerm = b * b - rightCorrection
    const nextRightSquares = rightSquares + rightTerm
    rightCorrection = (nextRightSquares - rightSquares) - rightTerm
    rightSquares = nextRightSquares
  }
  const denominator = Math.sqrt(leftSquares) * Math.sqrt(rightSquares)
  if (!Number.isFinite(denominator) || denominator === 0) return null
  return Math.max(-1, Math.min(1, dot / denominator))
}

/** Return the stable norm and max-absolute scale without allocating a copy. */
export function vectorScaleAndNorm(vector: ArrayLike<number>): { scale: number; scaledNorm: number } | null {
  if (vector.length === 0) return null
  let scale = 0
  for (let i = 0; i < vector.length; i++) {
    const value = vector[i]
    if (!Number.isFinite(value)) return null
    scale = Math.max(scale, Math.abs(value))
  }
  if (scale === 0) return null

  let squares = 0
  let correction = 0
  for (let i = 0; i < vector.length; i++) {
    const unit = vector[i] / scale
    const term = unit * unit - correction
    const next = squares + term
    correction = (next - squares) - term
    squares = next
  }
  const scaledNorm = Math.sqrt(squares)
  return Number.isFinite(scaledNorm) && scaledNorm > 0 ? { scale, scaledNorm } : null
}

export function hasFiniteNonZeroVector(vector: ArrayLike<number>): boolean {
  if (vector.length === 0) return false
  let nonZero = false
  for (let i = 0; i < vector.length; i++) {
    const value = vector[i]
    if (!Number.isFinite(value)) return false
    if (value !== 0) nonZero = true
  }
  return nonZero
}

export function normalizedMeanVector(
  vectors: readonly [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>],
): number[] | null {
  const dimensions = vectors[0].length
  if (dimensions === 0 || vectors.some(vector => vector.length !== dimensions)) return null
  const details = [vectorScaleAndNorm(vectors[0]), vectorScaleAndNorm(vectors[1]), vectorScaleAndNorm(vectors[2])]
  if (details.some(detail => detail === null)) return null

  const sum = new Array<number>(dimensions)
  for (let i = 0; i < dimensions; i++) {
    sum[i] = (vectors[0][i] / details[0]!.scale) / details[0]!.scaledNorm
      + (vectors[1][i] / details[1]!.scale) / details[1]!.scaledNorm
      + (vectors[2][i] / details[2]!.scale) / details[2]!.scaledNorm
  }
  const meanDetails = vectorScaleAndNorm(sum)
  if (meanDetails === null) return null
  for (let i = 0; i < dimensions; i++) {
    sum[i] = (sum[i] / meanDetails.scale) / meanDetails.scaledNorm
  }
  return sum
}
