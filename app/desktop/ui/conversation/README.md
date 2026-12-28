# Desktop Shared Conversation UI (`app/desktop/ui/conversation/`)

Shared conversation rendering, timeline reconciliation, reading-position tracking, and composer interaction used by the Workbench (`app/desktop/ui/work/`) and Companion chat page (`app/desktop/ui/companion/`).

## Modules

- `algorithms/markdown-blocks.js` — `splitMarkdownBlocks`, `preserveBreaks`, `wrapAnonymousText`, `createMarkdownRenderer`.
- `algorithms/avatar-layout.js` — `resolveMessageAvatarLayout`, `messageSpeakerSignature`, `resolveConversationSpeakers`.
- `algorithms/scroll.js` — `DEFAULT_BOTTOM_THRESHOLD`, `isNearBottom`, `findFirstVisibleRowIndex`, `captureScrollAnchor`, `computeAnchorScrollTop`.
- `algorithms/composer.js` — `isComposingEvent`, `classifyComposerKeydown`, `willPasteOverflow`, `shouldClearDraftAfterSend`, `resolveComposerButtonState`.
- `actions.js` — `copyText` (pure JS, Clipboard API with `execCommand` fallback).
- `markdown.jsx` — `CopyButton`, `Quote`, `MessageBoundary`, `formatMessageTime`, `createConversationMessage`, default `Markdown`, `MessageBody`, `mountMessage`.
- `row.js` — `createOwnerAvatarIcon`, `applyMessageAvatar`, `createStandardMessageRow`.
- `timeline.js` — `defaultShouldUpdateRow`, `reconcileRows`, `trackTimelineSelection`, `syncContainerAvatarLayout`, `createScrollController`.
- `composer.js` — `createComposerElement`, `bindComposerInteractions`, `fitTextarea`, `observeTextareaWidth`, `applyComposerButtonState`.
- `message.css`, `composer.css` — shared base styles (require `tokens.css` and `components.css` loaded first).
- `build.mjs` — `conversationEsbuildOptions()`, `readConversationStyles()`, `readConversationLicense()`.

## Build Notes

- Merge `conversationEsbuildOptions()` into consumer `esbuild` configs so `@pierre/words/core` and `@pierre/words/wasm` resolve with base64 loaders.
- Load `tokens.css`, `components.css`, and `readConversationStyles()` before page-specific styles.
- Keep `script-src 'wasm-unsafe-eval'` in pages that enforce CSP, and include `readConversationLicense()` in shipped notices.
- This module never depends on workbench globals, `workspace`, or `window.webkit.messageHandlers.work*`.
