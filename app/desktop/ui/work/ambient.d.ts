declare module '*.wasm' {
  const source: string
  export default source
}

declare module '*.woff2' {
  const source: string
  export default source
}

declare module '@pierre/words/wasm' {
  const bytes: Uint8Array<ArrayBuffer>
  export default bytes
}

declare const __WORK_TERMINAL_SCROLLBACK__: number

interface Window {
  desktopBridge?: {
    getPrimaryPasteEnabled?: () => boolean
  }
}
