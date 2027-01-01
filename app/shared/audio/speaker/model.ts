export const SPEAKER_MODEL = Object.freeze({
  fileName: 'ecapa-any-length.onnx',
  bytes: 84_251_116,
  sha256: '700b63064ee98981186f59f247d28e56f7f6ab265d8b50ebb450db5a8ce21dc7',
  repository: 'kenrunio/transcriber-speaker-onnx',
  revision: '4467ef1f92829ca0ff4bbdaa70d31f7d7d25c12c',
  upstreamPath: 'ecapa-any-length.onnx',
  license: 'Apache-2.0',
  modelUrl: 'https://huggingface.co/kenrunio/transcriber-speaker-onnx/resolve/4467ef1f92829ca0ff4bbdaa70d31f7d7d25c12c/ecapa-any-length.onnx',
  licenseUrl: 'https://huggingface.co/kenrunio/transcriber-speaker-onnx/resolve/4467ef1f92829ca0ff4bbdaa70d31f7d7d25c12c/LICENSE',
  upstreamModel: 'SpeechBrain spkrec-ecapa-voxceleb, trained on VoxCeleb 1 and 2',
})

export const SPEAKER_MODEL_NOTICE = [
  'ECAPA-TDNN speaker embedding model',
  `Repository: ${SPEAKER_MODEL.repository}`,
  `Pinned revision: ${SPEAKER_MODEL.revision}`,
  `File: ${SPEAKER_MODEL.upstreamPath}`,
  `Model URL: ${SPEAKER_MODEL.modelUrl}`,
  `License: ${SPEAKER_MODEL.license}; see ECAPA-MODEL-LICENSE.txt.`,
  `Origin: ${SPEAKER_MODEL.upstreamModel}.`,
  '',
].join('\n')
