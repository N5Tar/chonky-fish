export type VadWorkerEvent =
  | { readonly type: 'ready'; readonly inputs?: readonly string[]; readonly outputs?: readonly string[] }
  | { readonly type: 'speech-start'; readonly sampleIndex: number }
  | { readonly type: 'speech-end'; readonly sampleIndex: number }
  | { readonly type: 'samples'; readonly sampleIndex: number; readonly probability: number }
  | { readonly type: 'error'; readonly message: string; readonly code: string }
  | { readonly type: 'reset' }

export interface SileroVadOptions {
  readonly modelUrl?: string
  readonly ortBaseUrl?: string
  readonly ortModuleUrl?: string
  readonly wasmPaths?: unknown
  readonly threshold?: number
  readonly onSpeechStart?: (sampleIndex: number) => void
  readonly onSpeechEnd?: (sampleIndex: number) => void
  readonly onSamples?: (sampleIndex: number, probability: number) => void
  readonly onError?: (error: Error & { code: string }) => void
  readonly workerUrl?: string | URL
}

export interface SileroVad {
  start(): Promise<unknown>
  push(samples: Float32Array): Promise<void>
  reset(): void
  close(): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

export function createSileroVad({
  modelUrl,
  ortBaseUrl,
  ortModuleUrl = `${ortBaseUrl}/ort.min.js`,
  wasmPaths,
  threshold = 0.5,
  onSpeechStart = () => {},
  onSpeechEnd = () => {},
  onSamples = () => {},
  onError = () => {},
  workerUrl = new URL('./vad.worker.js', import.meta.url),
}: SileroVadOptions = {}): SileroVad {
  if (!modelUrl || !ortModuleUrl) {
    throw new TypeError('Silero modelUrl and ORT module URL are required')
  }
  let worker: Worker | null = null
  let readyResolve: (value: unknown) => void = () => {}
  let readyReject: (reason?: unknown) => void = () => {}
  let closed = false
  const ready = new Promise<unknown>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })

  return {
    start(): Promise<unknown> {
      if (worker) return ready
      const instance = new Worker(workerUrl, { name: 'chonkyfish-silero-vad' })
      worker = instance
      instance.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data
        if (!isRecord(data)) return
        if (data.type === 'ready') {
          readyResolve(data)
        } else if (data.type === 'speech-start' && typeof data.sampleIndex === 'number') {
          onSpeechStart(data.sampleIndex)
        } else if (data.type === 'speech-end' && typeof data.sampleIndex === 'number') {
          onSpeechEnd(data.sampleIndex)
        } else if (
          data.type === 'samples'
          && typeof data.sampleIndex === 'number'
          && typeof data.probability === 'number'
        ) {
          onSamples(data.sampleIndex, data.probability)
        } else if (data.type === 'error') {
          const error = Object.assign(
            new Error(typeof data.message === 'string' ? data.message : String(data.message ?? '')),
            { code: typeof data.code === 'string' ? data.code : 'VOICE_VAD_FAILED' },
          )
          readyReject(error)
          onError(error)
        }
      }
      instance.onerror = (event: ErrorEvent) => {
        const error = Object.assign(new Error(event.message || 'VAD Worker failed'), {
          code: 'VOICE_VAD_WORKER_FAILED',
        })
        readyReject(error)
        onError(error)
      }
      instance.postMessage({ type: 'init', modelUrl, ortBaseUrl, ortModuleUrl, wasmPaths, threshold })
      return ready
    },
    async push(samples: Float32Array): Promise<void> {
      if (!(samples instanceof Float32Array)) throw new TypeError('VAD requires Float32Array')
      await ready
      if (!closed && worker) {
        const copy = samples.slice()
        worker.postMessage({ type: 'pcm', samples: copy.buffer }, [copy.buffer])
      }
    },
    reset(): void {
      if (!closed) worker?.postMessage({ type: 'reset' })
    },
    close(): void {
      if (closed) return
      closed = true
      worker?.postMessage({ type: 'close' })
      worker?.terminate()
      worker = null
    },
  }
}
