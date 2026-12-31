const EMPTY_F32 = new Float32Array(0)

export interface LinearResampler {
  process(input: Float32Array): Float32Array
  flush(): Float32Array
  reset(): void
  readonly phase: number
}

export function createLinearResampler(inputRate: number, outputRate = 16000): LinearResampler {
  if (
    !Number.isFinite(inputRate)
    || inputRate < 8000
    || inputRate > 192000
    || !Number.isInteger(outputRate)
    || outputRate < 8000
    || outputRate > 48000
  ) {
    throw new RangeError('Sample rates are unsupported')
  }
  const step = inputRate / outputRate
  let pending: Float32Array = EMPTY_F32
  let position = 0

  return {
    process(input: Float32Array): Float32Array {
      if (!(input instanceof Float32Array)) {
        throw new TypeError('Resampler input must be Float32Array')
      }
      const pendingLen = pending.length
      const inputLen = input.length
      const total = pendingLen + inputLen
      const outLen = Math.max(0, Math.floor((total - position - 1) / step))
      const out = outLen === 0 ? EMPTY_F32 : new Float32Array(outLen)
      let count = 0
      while (position + 1 < total && count < outLen) {
        const left = Math.floor(position)
        const fraction = position - left
        const s0 = left < pendingLen ? pending[left] : input[left - pendingLen]
        const s1 = left + 1 < pendingLen ? pending[left + 1] : input[left + 1 - pendingLen]
        out[count++] = s0 * (1 - fraction) + s1 * fraction
        position += step
      }
      const consumed = Math.floor(position)
      if (consumed >= total) {
        pending = EMPTY_F32
      } else if (consumed >= pendingLen) {
        pending = input.slice(consumed - pendingLen)
      } else if (inputLen === 0) {
        pending = pending.slice(consumed)
      } else {
        const keepPending = pendingLen - consumed
        const nextPending = new Float32Array(keepPending + inputLen)
        nextPending.set(pending.subarray(consumed), 0)
        nextPending.set(input, keepPending)
        pending = nextPending
      }
      position -= consumed
      if (count === outLen) return outLen === 0 ? new Float32Array(0) : out
      return out.slice(0, count)
    },
    flush(): Float32Array {
      if (!pending.length) {
        pending = EMPTY_F32
        position = 0
        return new Float32Array(0)
      }
      const out = new Float32Array(1)
      out[0] = pending[Math.min(Math.floor(position), pending.length - 1)]
      pending = EMPTY_F32
      position = 0
      return out
    },
    reset(): void {
      pending = EMPTY_F32
      position = 0
    },
    get phase(): number {
      return position
    },
  }
}

export function floatToPcm16(samples: ArrayLike<number>): Int16Array {
  const length = samples.length
  const out = new Int16Array(length)
  for (let i = 0; i < length; i++) {
    const raw = samples[i]
    const x = raw < -1 ? -1 : raw > 1 ? 1 : raw
    out[i] = x < 0 ? Math.round(x * 32768) : Math.round(x * 32767)
  }
  return out
}
