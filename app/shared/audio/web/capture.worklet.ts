export type {}

interface WorkletPortMessage {
  readonly type?: string
}

interface WorkletPort {
  onmessage: ((event: { readonly data?: WorkletPortMessage }) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
}

declare class AudioWorkletProcessor {
  readonly port: WorkletPort
  constructor()
}

declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessor & {
    process(inputs: ReadonlyArray<ReadonlyArray<Float32Array>>): boolean
  },
): void

class VoiceCaptureProcessor extends AudioWorkletProcessor {
  sequence = 0;
  closed = false;
  constructor() {
    super();
    this.port.onmessage = (event) => {
      if (event.data?.type === 'close') this.closed = true;
    };
  }
  process(inputs: ReadonlyArray<ReadonlyArray<Float32Array>>): boolean {
    if (this.closed) return false;
    const channels = inputs[0];
    if (!channels?.length || !channels[0]?.length) return true;
    const length = channels[0].length, mono = new Float32Array(length);
    const channelCount = channels.length;
    if (channelCount === 1) {
      mono.set(channels[0]);
    } else {
      for (let c = 0; c < channelCount; c++) {
        const channel = channels[c];
        for (let i = 0; i < length; i++) mono[i] += channel[i] / channelCount;
      }
    }
    this.port.postMessage({ type: 'pcm', sequence: this.sequence, samples: mono }, [mono.buffer]);
    this.sequence += length;
    return true;
  }
}
registerProcessor('chonkyfish-voice-capture', VoiceCaptureProcessor);
