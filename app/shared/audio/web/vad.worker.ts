export type {}

interface OrtTensor {
  readonly data: ArrayLike<number> | Float32Array | BigInt64Array
}

interface OrtSession {
  readonly inputNames: readonly string[]
  readonly outputNames: readonly string[]
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor | undefined>>
  release(): void
}

interface OrtRuntime {
  readonly env: {
    readonly wasm: {
      numThreads: number
      proxy: boolean
      wasmPaths?: unknown
    }
  }
  readonly Tensor: new (
    type: string,
    data: Float32Array | BigInt64Array,
    dims: readonly number[],
  ) => OrtTensor
  readonly InferenceSession: {
    create(
      modelUrl: string,
      options: { readonly executionProviders: readonly string[]; readonly graphOptimizationLevel: string },
    ): Promise<OrtSession>
  }
}

interface VadWorkerMessage {
  readonly type?: string
  readonly threshold?: number
  readonly ortModuleUrl?: string
  readonly wasmPaths?: unknown
  readonly modelUrl?: string
  readonly samples?: ArrayBuffer | Float32Array
}

interface VadWorkerScope {
  ort?: OrtRuntime
  postMessage(message: unknown): void
  onmessage: ((event: { readonly data?: VadWorkerMessage }) => Promise<void>) | null
}

declare function importScripts(...urls: string[]): void
declare function close(): void
declare const self: VadWorkerScope

let session: OrtSession | null = null, ortRuntime: OrtRuntime | undefined, state: OrtTensor | undefined, pending = new Float32Array(0), samplesSeen = 0;
let active = false, activeFrames = 0, silentFrames = 0, threshold = 0.5;
let inferenceQueue: Promise<void> = Promise.resolve(), queuedSamples = 0, paused = false, generation = 0;
let context = new Float32Array(64);
const WINDOW = 512, CONTEXT = 64, SAMPLE_RATE = 16000, MAX_BACKLOG_SAMPLES = SAMPLE_RATE / 2;
function send(type: string, extra: Record<string, unknown> = {}): void { self.postMessage({ type, ...extra }); }
function tensor(data: Float32Array, dims: readonly number[]): OrtTensor {
  if (!ortRuntime) throw new Error('VAD runtime is not initialized');
  return new ortRuntime.Tensor('float32', data, dims);
}
async function infer(frame: Float32Array, expectedGeneration: number): Promise<number | null> {
  if (!session || !ortRuntime) return null;
  const inputName = session.inputNames.find((x) => /input/i.test(x)) || session.inputNames[0];
  const stateName = session.inputNames.find((x) => /state/i.test(x));
  const srName = session.inputNames.find((x) => /^sr$/i.test(x) || /sample.?rate/i.test(x));
  const feeds: Record<string, OrtTensor> = { [inputName]: tensor(frame, [1, CONTEXT + WINDOW]) };
  const previousState = state;
  if (stateName && previousState) feeds[stateName] = previousState;
  if (srName) feeds[srName] = new ortRuntime.Tensor('int64', BigInt64Array.from([16000n]), []);
  const result = await session.run(feeds);
  if (expectedGeneration !== generation) return null;
  const probabilityName = session.outputNames.find((x) => /output|prob/i.test(x)) || session.outputNames[0];
  const probability = Number(result[probabilityName]?.data?.[0] ?? 0);
  const nextStateName = session.outputNames.find((x) => /state/i.test(x));
  if (nextStateName) state = result[nextStateName];
  context = new Float32Array(frame.subarray(WINDOW));
  return Number.isFinite(probability) ? probability : 0;
}
async function consume(data: Float32Array, expectedGeneration: number): Promise<void> {
  const joined = pending.length === 0 ? data : new Float32Array(pending.length + data.length);
  if (pending.length !== 0) { joined.set(pending); joined.set(data, pending.length); }
  let offset = 0;
  while (offset + WINDOW <= joined.length && session) {
    const input = new Float32Array(CONTEXT + WINDOW);
    input.set(context);
    input.set(joined.subarray(offset, offset + WINDOW), CONTEXT);
    const probability = await infer(input, expectedGeneration);
    if (expectedGeneration !== generation || probability === null) return;
    const frameStart = samplesSeen; samplesSeen += WINDOW; offset += WINDOW;
    if (probability >= threshold) { activeFrames++; silentFrames = 0; if (!active && activeFrames >= 2) { active = true; send('speech-start', { sampleIndex: frameStart - WINDOW }); } }
    else { activeFrames = 0; silentFrames++; if (active && silentFrames >= 12) { active = false; send('speech-end', { sampleIndex: frameStart - (silentFrames - 1) * WINDOW }); } }
    send('samples', { sampleIndex: samplesSeen, probability });
  }
  pending = joined.slice(offset);
}
self.onmessage = async ({ data }) => {
  try {
    if (data?.type === 'init') {
      threshold = typeof data.threshold === 'number' && Number.isFinite(data.threshold) ? data.threshold : 0.5;
      if (typeof data.ortModuleUrl !== 'string' || typeof data.modelUrl !== 'string') {
        throw new TypeError('VAD init requires ortModuleUrl and modelUrl');
      }
      importScripts(data.ortModuleUrl);
      ortRuntime = self.ort;
      if (!ortRuntime) throw new Error('ONNX runtime did not register self.ort');
      ortRuntime.env.wasm.numThreads = 1;
      ortRuntime.env.wasm.proxy = false;
      if (data.wasmPaths) ortRuntime.env.wasm.wasmPaths = data.wasmPaths;
      session = await ortRuntime.InferenceSession.create(data.modelUrl, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      const stateInput = session.inputNames.find((x) => /state/i.test(x));
      if (stateInput) state = tensor(new Float32Array(2 * 1 * 128), [2, 1, 128]);
      send('ready', { inputs: session.inputNames, outputs: session.outputNames });
    } else if (data?.type === 'pcm' && session && !paused) {
      const copy = data.samples ? new Float32Array(data.samples) : new Float32Array(0);
      const expectedGeneration = generation;
      queuedSamples += copy.length;
      if (queuedSamples > MAX_BACKLOG_SAMPLES) { queuedSamples -= copy.length; paused = true; send('error', { message: 'VAD inference is more than 500 ms behind capture', code: 'VOICE_VAD_BACKLOG' }); return; }
      inferenceQueue = inferenceQueue.then(() => { if (expectedGeneration === generation && !paused) return consume(copy, expectedGeneration); }).catch((e: unknown) => { paused = true; send('error', { message: String(e instanceof Error ? e.message : e), code: 'VOICE_VAD_FAILED' }); }).finally(() => { queuedSamples -= copy.length; });
    }
    else if (data?.type === 'reset') { generation++; state = tensor(new Float32Array(2 * 1 * 128), [2, 1, 128]); context = new Float32Array(CONTEXT); pending = new Float32Array(0); samplesSeen = 0; active = false; activeFrames = 0; silentFrames = 0; paused = false; send('reset'); }
    else if (data?.type === 'close') { session?.release(); session = null; close(); }
  } catch (e: unknown) { send('error', { message: String(e instanceof Error ? e.message : e), code: 'VOICE_VAD_FAILED' }); }
};
