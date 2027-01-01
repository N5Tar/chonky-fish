// T3's composer uses an inline ProseMirror atom. Keep ordinary drafts in the
// native textarea and use the same UTF-16 cursor positions in both editors.
import { Schema } from 'prosemirror-model'
import type { Node as ProseMirrorNode } from 'prosemirror-model'
import { EditorState, TextSelection } from 'prosemirror-state'
import type { Transaction } from 'prosemirror-state'
import { EditorView } from 'prosemirror-view'
import { history, undo, redo } from 'prosemirror-history'
import { citationMark, citationParts } from '../../work/algorithms/citations.ts'
import type { DraftCitation, DraftCitationEntry } from '../../work/composer-types.ts'
import type { CitationAnchor, RevealReference } from './timeline-types.ts'
import { responseLabel } from './algorithms/response.ts'
import { citationComments } from './citation-comments.ts'
import type { ComposerMenuController } from './composer-menu.ts'
import type { DictationController } from './dictation.ts'

export interface CitationDraftValue {
  readonly text: string
  readonly citations?: readonly DraftCitationEntry[]
}

export interface CitationEditorOptions {
  readonly update: (draft: CitationDraftValue) => boolean
  readonly submit: (alternate?: boolean) => void
  readonly reveal: (reference: RevealReference) => void
  readonly menu: ComposerMenuController
  readonly speech: DictationController
  readonly fit: () => void
  readonly refresh: () => void
}

export interface CitationEditorController {
  sync(draft: CitationDraftValue, switched: boolean): void
  insert(citation: DraftCitation, anchor?: CitationAnchor): boolean
  selection(): { readonly start: number; readonly end: number }
  focus(cursor?: number): void
  replace(text: string, start: number, end: number): boolean
  preview(text: string | null, start: number, end: number): boolean
  flush(): boolean
  readonly invalid: boolean
}

const get = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

const schema = new Schema({
  nodes: {
    doc: { content: 'inline*', whitespace: 'pre' },
    text: { group: 'inline' },
    citation: {
      group: 'inline',
      inline: true,
      atom: true,
      selectable: false,
      attrs: { citation: {} },
      leafText: node => (node.attrs.citation as DraftCitation).text,
      toDOM: node => ['span', (node.attrs.citation as DraftCitation).text],
    },
  },
})

function documentFrom(draft: CitationDraftValue): ProseMirrorNode {
  return schema.node(
    'doc',
    null,
    citationParts(draft).filter(Boolean).map(part =>
      typeof part === 'string' ? schema.text(part) : schema.node('citation', { citation: part })),
  )
}

function read(doc: ProseMirrorNode): CitationDraftValue {
  let text = ''
  const citations: DraftCitationEntry[] = []
  doc.forEach((node, offset) => {
    if (node.isText) text += node.text ?? ''
    else {
      citations.push({ offset, citation: node.attrs.citation as DraftCitation })
      text += citationMark
    }
  })
  return { text, citations }
}

export function citationEditor(
  editor: HTMLTextAreaElement,
  { update, submit, reveal, menu, speech, fit, refresh }: CitationEditorOptions,
): CitationEditorController {
  let view: EditorView | null = null
  let previewBase: EditorState | null = null
  let value: CitationDraftValue | null = null
  let publishing = false
  const comments = citationComments({ speech, submit, focus, refresh })

  function chip(node: ProseMirrorNode, _view: EditorView, getPos: () => number | undefined) {
    const template = get<HTMLTemplateElement>('citationChip')
    const dom = template.content.firstElementChild!.cloneNode(true) as HTMLElement
    const source = dom.querySelector<HTMLButtonElement>('.citation-source')!
    const c = node.attrs.citation as DraftCitation
    const icon = get<HTMLElement>('citeSelection').querySelector('svg')
    if (icon) source.prepend(icon.cloneNode(true))
    const labelSpan = source.querySelector('span')
    if (labelSpan) labelSpan.textContent = responseLabel({ text: (c.comment || c.text).replace(/\s+/g, ' ') })
    source.dataset.linkTooltip = c.text
    source.setAttribute('aria-label', '查看引用原文 · ' + responseLabel(c))
    source.onclick = () => reveal(c)
    const editBtn = dom.querySelector<HTMLButtonElement>('.citation-edit')
    if (editBtn) editBtn.onclick = () => {
      const pos = getPos()
      if (pos !== undefined) edit(pos)
    }
    return { dom, stopEvent: () => true, ignoreMutation: () => true }
  }

  function edit(pos: number, anchor?: CitationAnchor, inserted?: { readonly start: number; readonly end: number }): void {
    const active = view
    if (!active) return
    let node: ProseMirrorNode | null = active.state.doc.nodeAt(pos)
    if (!node) return
    const citation = node.attrs.citation as DraftCitation
    function saveComment(comment: string): boolean {
      if (!active || active !== view || !node || active.state.doc.nodeAt(pos) !== node) return false
      const currentCitation = node.attrs.citation as DraftCitation
      if (comment === (currentCitation.comment || '')) return true
      const next: DraftCitation = { ...citation, comment: comment || undefined }
      // The popup textarea has its own undo stack. Don't add a PM step for every keystroke.
      const tr = active.state.tr.setNodeMarkup(pos, null, { citation: next }).setMeta('addToHistory', false)
      if (!apply(tr)) return false
      node = active.state.doc.nodeAt(pos)
      return true
    }
    comments.open({
      citation,
      anchor,
      get chip() {
        const dom = active.nodeDOM(pos)
        return dom instanceof Element ? dom : null
      },
      save: saveComment,
      cancel() {
        if (!inserted) {
          saveComment(citation.comment || '')
          return
        }
        if (active !== view || active.state.doc.nodeAt(pos) !== node) return
        apply(active.state.tr.delete(inserted.start, inserted.end))
        if (!value?.citations?.length) {
          reset()
          editor.setSelectionRange(inserted.start, inserted.start)
        }
      },
    })
  }

  function apply(tr: Transaction): boolean {
    if (!view || previewBase) return false
    const next = view.state.apply(tr)
    const draft = tr.docChanged ? read(next.doc) : value
    if (!draft) return false
    if (tr.docChanged) {
      publishing = true
      try {
        if (!update(draft)) return false
      } finally { publishing = false }
    }
    value = draft
    view.updateState(next)
    if (tr.docChanged && view.hasFocus() && !view.composing) menu.update()
    return true
  }

  function create(draft: CitationDraftValue, cursor: number): void {
    const doc = documentFrom(draft)
    value = draft
    view = new EditorView(node => { editor.after(node) }, {
      state: EditorState.create({ doc, selection: TextSelection.create(doc, cursor), plugins: [history()] }),
      attributes: { id: 'citedDraft', role: 'textbox', 'aria-multiline': 'true', 'aria-label': '工作指令', 'aria-controls': 'composerMenu' },
      editable: () => !editor.readOnly,
      nodeViews: { citation: chip },
      dispatchTransaction: apply,
      handlePaste(pm, event) {
        if (event.defaultPrevented) return true
        const text = event.clipboardData?.getData('text/plain')
        if (text) pm.dispatch(pm.state.tr.insertText(text.replace(/\r\n?/g, '\n').replaceAll('\x1e', '')).scrollIntoView())
        return true
      },
      handleDrop: () => true,
      clipboardTextSerializer(slice) {
        return slice.content.textBetween(0, slice.content.size, '\n', node => {
          const { text, comment } = node.attrs.citation as DraftCitation
          return comment ? text + '\n批注：' + comment : text
        })
      },
      handleKeyDown(pm, event) {
        if (pm.composing || event.isComposing || event.keyCode === 229) return false
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
          return (event.shiftKey ? redo : undo)(pm.state, pm.dispatch)
        }
        // Reuse the native composer's completion, save and send shortcuts.
        const key = new KeyboardEvent('keydown', {
          key: event.key, code: event.code, cancelable: true,
          metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, repeat: event.repeat,
        })
        if (!editor.dispatchEvent(key)) return true
        if (event.key !== 'Enter' || event.ctrlKey) return false
        pm.dispatch(pm.state.tr.insertText('\n').scrollIntoView())
        return true
      },
    })
    view.dom.addEventListener('blur', () => { menu.close() })
    view.dom.addEventListener('compositionstart', () => { menu.close() })
    view.dom.addEventListener('compositionend', () => { requestAnimationFrame(() => { if (view?.hasFocus()) menu.update() }) })
    view.dom.addEventListener('click', () => { if (view?.hasFocus()) menu.update() })
    editor.classList.add('citation-backing')
    editor.setAttribute('aria-hidden', 'true')
    editor.tabIndex = -1
  }

  // In WebKit even setSelectionRange on the unfocused textarea can redirect
  // the next edit to it. While rich, only ProseMirror owns the selection.
  function selection(): { start: number; end: number } {
    return view ? { start: view.state.selection.from, end: view.state.selection.to }
      : { start: editor.selectionStart, end: editor.selectionEnd }
  }

  function focus(cursor?: number): void {
    if (!view) {
      editor.focus({ preventScroll: true })
      if (cursor != null) editor.setSelectionRange(cursor, cursor)
      return
    }
    if (cursor != null) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, cursor)))
    view.focus()
  }

  editor.addEventListener('focus', () => { if (view) focus() })

  function replace(text: string, start: number, end: number): boolean {
    if (!view) {
      editor.setRangeText(text, start, end, 'end')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      focus(start + text.length)
      return true
    }
    const tr = view.state.tr.insertText(text, start, end)
    tr.setSelection(TextSelection.create(tr.doc, start + text.length))
    if (!apply(tr.scrollIntoView())) return false
    focus()
    return true
  }

  // Keep inline citation nodes and undo history untouched until the final edit.
  function preview(text: string | null, start: number, end: number): boolean {
    if (!view) return false
    if (text === null) {
      if (previewBase) view.updateState(previewBase)
      previewBase = null
    } else {
      previewBase ??= view.state
      const tr = previewBase.tr.insertText(text, start, end)
      tr.setSelection(TextSelection.create(tr.doc, start + text.length))
      view.updateState(previewBase.apply(tr.scrollIntoView()))
    }
    return true
  }

  function reset(): void {
    previewBase = null
    comments.reset()
    if (!view) return
    const hadFocus = view.hasFocus()
    view.destroy()
    view = null
    value = null
    editor.classList.remove('citation-backing')
    editor.removeAttribute('aria-hidden')
    editor.removeAttribute('tabindex')
    fit()
    if (hadFocus) editor.focus({ preventScroll: true })
  }

  function sync(draft: CitationDraftValue, switched: boolean): void {
    if (publishing) return
    if (switched || !draft.text) reset()
    if (!view && !draft.citations) return
    if (view && value && value.text === draft.text && JSON.stringify(value.citations || []) === JSON.stringify(draft.citations || [])) {
      if (view.editable === editor.readOnly) view.setProps({})
      return
    }
    const cursor = Math.min(selection().start, draft.text.length)
    reset()
    if (draft.citations) create(draft, switched ? draft.text.length : cursor)
  }

  function insert(citation: DraftCitation, anchor?: CitationAnchor): boolean {
    menu.close()
    const cursor = view ? view.state.selection.head : editor.selectionEnd
    const text = editor.value
    if (!view) create({ text }, cursor)
    if (!view) return false
    const before = cursor && !/\s/.test(text[cursor - 1] ?? '') ? ' ' : ''
    const after = text[cursor] === ' ' ? '' : ' '
    const pos = cursor + before.length
    const tr = view.state.tr
    if (before) tr.insertText(before, cursor)
    tr.insert(pos, schema.node('citation', { citation }))
    if (after) tr.insertText(after, pos + 1)
    tr.setSelection(TextSelection.create(tr.doc, pos + 2))
    if (!apply(tr)) {
      if (!value?.citations?.length) reset()
      return false
    }
    edit(pos, anchor, { start: cursor, end: pos + 1 + after.length })
    return true
  }

  return {
    sync,
    insert,
    selection,
    focus,
    replace,
    preview,
    flush: comments.flush,
    get invalid() { return comments.invalid },
  }
}
