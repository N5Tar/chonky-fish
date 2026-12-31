declare module 'katex' {
  export interface KatexOptions {
    readonly output?: 'html' | 'mathml' | 'htmlAndMathml'
    readonly displayMode?: boolean
    readonly trust?: boolean
    readonly throwOnError?: boolean
    readonly strict?: boolean | 'ignore' | 'warn' | 'error'
    readonly maxSize?: number
    readonly maxExpand?: number
  }

  export function render(tex: string, element: HTMLElement, options?: KatexOptions): void
}
