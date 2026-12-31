declare module '*.css' {
  const css: string
  export default css
}

declare module '*.svg' {
  const dataUrl: string
  export default dataUrl
}

declare const __OWNER_AVATAR_PRESETS__: Readonly<Record<string, string>>
