import React, { createContext, memo, useContext, useState } from 'react'
import type { ComponentType, ReactNode, RefObject } from 'react'
import { BookmarkPlus, GitFork, Pencil, RotateCw, Reply as ReplyIcon } from 'lucide-react'
import { copyableDraftText, decodeDraft, fileName } from '../../../work/algorithms/composer.ts'
import { citationParts } from '../../../work/algorithms/citations.ts'
import { t, useLocale } from '../../i18n.ts'
import { CopyButton, createConversationMessage } from '../../conversation/markdown.tsx'
import { responseLabel, responseTime } from '../algorithms/response.ts'
import { fileHref } from '../composer-files.ts'
import type { AssistantCitation, AssistantMessage, IssueSummary, ReplyReference, RetryState, RevealReference } from '../timeline-types.ts'
import { destination, imageSource, linkProseFiles, referenceHref } from './algorithms/destination.ts'
import { handleMarkdownFragmentClick } from './algorithms/t3/markdownFragments.ts'
import { maskMarkdownFrontmatter } from './algorithms/t3/prose.ts'
import { CodeBlock, type CodeBlockProps } from './code-block.tsx'
import { Diagram, Preview } from './diagram.tsx'
import { MarkdownTable } from './table.tsx'
import { FileIcon } from './file-icon.tsx'
import { splitVisualBlocks } from './algorithms/visual-blocks.ts'
import { VisualFrame } from './visual-frame.tsx'

declare const __MARKDOWN_CACHE_CHARS__: number
declare const __MARKDOWN_ENTRY_OVERHEAD__: number

interface WorkWebkitWindow extends Window {
  webkit?: {
    messageHandlers?: {
      workFiles?: unknown
      workBrowser?: unknown
      workVisual?: unknown
    }
  }
}

interface HastNodeLike {
  readonly properties?: Readonly<Record<string, unknown>>
}

export interface WorkRenderMessage {
  readonly id?: string
  readonly role: string
  readonly text: string
  readonly turnId?: string
  readonly status?: string
  readonly retry?: RetryState | null
  readonly forkable?: boolean
  readonly forking?: boolean
  readonly completedAt?: string | null
  readonly issue?: IssueSummary
}

export interface WorkMessageActions {
  readonly correct?: (id: string) => void
  readonly retry?: (turnId: string) => void
  readonly fork?: (id: string) => void
  readonly reply?: (message: AssistantMessage, body: HTMLDivElement | null) => void
  readonly publish?: (issueId: number, messageId: string, text: string) => void
  readonly reveal?: (ref: RevealReference | ReplyReference | AssistantCitation) => void
}

type MarkdownComponent = ComponentType<{
  readonly text: string
  readonly user?: boolean
  readonly streaming?: boolean
  readonly nested?: boolean
  readonly lineBreaks?: boolean
}>

const Directory = createContext('')

function Link({ href, children, id, 'data-footnote-ref': ref, 'data-footnote-backref': back }: {
  readonly href?: string
  readonly children?: ReactNode
  readonly id?: string
  readonly 'data-footnote-ref'?: string
  readonly 'data-footnote-backref'?: string
}) {
  useLocale()
  const cwd = useContext(Directory)
  if (href?.startsWith('#')) {
    return <a href={href} id={id} data-footnote-ref={ref} data-footnote-backref={back}
      onClick={event => handleMarkdownFragmentClick(event, href)}>{children}</a>
  }
  const target = destination(href, cwd)
  if (!target) return <>{children}</>
  const ports = (window as WorkWebkitWindow).webkit?.messageHandlers
  if (!(target.path ? ports?.workFiles : ports?.workBrowser)) {
    const plugin = t(target.path ? 'message.pluginFiles' : 'message.pluginBrowser')
    return <span data-link-tooltip={t('message.pluginDisabled', { target: target.path || target.href, plugin })}>{children}</span>
  }
  return <a href={target.href} data-link-tooltip={target.path || target.href} data-line={target.line}
    className={target.path ? 'chat-markdown-file-link' : undefined}>{target.path && <FileIcon path={target.path} />}{children}</a>
}

function InlineCode({ children, node }: { readonly children?: ReactNode; readonly node?: HastNodeLike }) {
  const cwd = useContext(Directory)
  const text = typeof children === 'string' ? children : ''
  const href = node?.properties?.dataInlineCode !== undefined ? referenceHref(text) : undefined
  const file = href ? destination(href, cwd) : null
  return file && href
    ? <Link href={href}>{file.path ? text.split('/').at(-1) || text : text}</Link>
    : <code>{children}</code>
}

const INLINE_IMAGE = /^data:image\/(?:png|gif|webp|jpeg);base64,[a-z\d+/]+=*$/i

function Image({ src, alt, node }: { readonly src?: string; readonly alt?: string; readonly node?: HastNodeLike }) {
  useLocale()
  const cwd = useContext(Directory)
  const [failed, setFailed] = useState<string | null>(null)
  const [retry, retryViewed] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const lightSrc = node?.properties?.dataLightSrc
  const original = typeof lightSrc === 'string' ? lightSrc : src
  const titleProp = node?.properties?.dataMarkdownTitle
  const name = alt || (typeof titleProp === 'string' ? titleProp : '') || t('message.imageFallback')
  const inline = typeof original === 'string' && INLINE_IMAGE.test(original)
  const target = inline ? null : destination(original, cwd)
  const targetPath = target?.path
  const sidebar = Boolean(targetPath && (window as WorkWebkitWindow).webkit?.messageHandlers?.workFiles)
  const image = inline && typeof original === 'string'
    ? original
    : sidebar && target ? imageSource(target.href, retry === target.href) : null
  function unavailable() {
    // A reply can reuse a screenshot the CLI opened in the macOS temp directory.
    if (sidebar && target && targetPath && retry !== target.href && !targetPath.startsWith(cwd + '/')) {
      retryViewed(target.href)
    } else setFailed(image)
  }
  if (!image || failed === image) {
    return target ? <Link href={target.href}>{name}</Link> : <span>{name}</span>
  }
  return <>
    <button type="button" className="markdown-image" data-preview-href={sidebar && target ? target.href : undefined}
      aria-label={t(sidebar ? 'message.openInSidebar' : 'message.zoomImage', { name })} onClick={sidebar ? undefined : () => setExpanded(true)}>
      <img src={image} alt={name} onError={unavailable} />
    </button>
    {expanded && <Preview src={image} alt={name} close={() => setExpanded(false)} />}
  </>
}

function CitationCard({ citation, reveal }: {
  readonly citation: AssistantCitation
  readonly reveal?: WorkMessageActions['reveal']
}) {
  useLocale()
  const flat = (value: string) => value.replace(/\s+/g, ' ')
  const { prefix, suffix, text, comment } = citation
  return <div className="sent-citation">
    <button type="button" className="response-card" dir="auto" onClick={() => reveal?.(citation)}
      aria-label={t('message.jumpToCitation', { label: responseLabel(citation) })}>
      <span>{prefix && '…' + flat(prefix)}
        {prefix || suffix ? <mark>{flat(text)}</mark> : flat(text)}
        {suffix && flat(suffix) + '…'}</span>
    </button>
    {comment && <div dir="auto">{comment}</div>}
  </div>
}

const Reply = memo(function Reply({ text, streaming, user, lineBreaks, published, reveal, Markdown }: {
  readonly text: string
  readonly streaming: boolean
  readonly user: boolean
  readonly lineBreaks: boolean
  readonly published: boolean
  readonly reveal?: WorkMessageActions['reveal']
  readonly Markdown: MarkdownComponent
}) {
  useLocale()
  // Parse a document before Words can strip its head or turn indented CSS into code.
  const enabled = !user && !lineBreaks && Boolean((window as WorkWebkitWindow).webkit?.messageHandlers?.workVisual)
  const parts = enabled ? splitVisualBlocks(text, streaming) : null
  if (enabled && published) return <VisualFrame html={text} title={parts?.find(p => p.type === 'visual')?.title} />
  if (user) {
    const draft = decodeDraft(text)
    const reply = draft.replyTo
    if (draft.files.length || reply || draft.citations || draft.issue || draft.invalidIssue) return <>
      {draft.issue && <div className="sent-issue">#{draft.issue.id} {draft.issue.title}</div>}
      {draft.invalidIssue && <div className="sent-issue">{t('message.invalidIssueRef')}</div>}
      {reply && <button type="button" className="response-card" dir="auto"
        aria-label={t('message.jumpToReply', { label: responseLabel(reply) })} onClick={() => reveal?.(reply)}>
        {!!reply.agents.length && <strong className="truncate">{reply.agents.join(t('composer.listSeparator'))}</strong>}
        <span>{reply.text}</span>
      </button>}
      {!!draft.files.length && <div className="sent-files">{draft.files.map(file => file.kind === 'image'
        ? <Image key={file.path} src={fileHref(file.path)} alt={fileName(file)} />
        : <Link key={file.path} href={fileHref(file.path)}>{file.kind === 'skill' ? '$' : ''}{fileName(file)}</Link>)}</div>}
      {citationParts(draft).map((part, index) => typeof part === 'string'
        ? part.trim() && <Markdown key={index} text={part} user streaming={streaming} lineBreaks={lineBreaks} />
        : <CitationCard key={index} citation={part} reveal={reveal} />)}
    </>
  }
  if (!parts) return <Markdown text={text} user={user} streaming={streaming} lineBreaks={lineBreaks} />
  return parts.map((part, i) => part.type === 'visual'
    ? <VisualFrame key={i} {...part} />
    : <Markdown key={i} text={part.text} streaming={streaming && i === parts.length - 1} />)
})

function UserActions({ message, actions, copyTextValue }: {
  readonly message: WorkRenderMessage
  readonly actions?: WorkMessageActions
  readonly copyTextValue: string
}) {
  useLocale()
  return <div className="user-actions">
    {copyTextValue && <CopyButton text={copyTextValue} titleKey="message.copyMessage" className="copy-message" />}
    {actions?.correct && message.id &&
      <button className="tool-icon" type="button" aria-label={t('message.correct')} data-link-tooltip={t('message.correctTooltip')}
        disabled={message.forking} aria-busy={message.forking} onClick={() => { if (message.id) actions.correct?.(message.id) }}>
        <Pencil aria-hidden="true" />
      </button>}
  </div>
}

function ResponseActions({ message, actions, bodyRef }: {
  readonly message: WorkRenderMessage
  readonly actions?: WorkMessageActions
  readonly bodyRef: RefObject<HTMLDivElement | null>
}) {
  useLocale()
  const time = responseTime(message.completedAt)
  const publishLabel = message.issue && t('message.publishToIssue', { id: message.issue.id, title: message.issue.title })
  const retry = actions?.retry
  const turnId = message.turnId
  return <div className="response-actions">
    {retry && turnId && message.retry &&
      <button className="tool-icon retry-reply" type="button" disabled={message.retry !== 'ready'}
        onClick={() => retry(turnId)} data-link-tooltip={t('message.retryTooltip')}>
        <RotateCw aria-hidden="true" />{t('message.retry')}
      </button>}
    <CopyButton text={message.text} />
    {actions?.fork && message.forkable && message.id &&
      <button className="tool-icon" type="button" aria-label={t('message.fork')} data-link-tooltip={t('message.fork')}
        disabled={message.forking} aria-busy={message.forking} onClick={() => { if (message.id) actions.fork?.(message.id) }}>
        <GitFork aria-hidden="true" />
      </button>}
    {actions?.reply && message.status !== 'continuation' && message.role === 'assistant' && message.id &&
      <button className="tool-icon" type="button" aria-label={t('message.reply')} data-link-tooltip={t('message.reply')}
        onClick={() => { if (message.role === 'assistant' && message.id) actions.reply?.({ ...message, id: message.id, role: 'assistant' }, bodyRef.current) }}>
        <ReplyIcon aria-hidden="true" />
      </button>}
    {message.issue && actions?.publish && message.id &&
      <button className="tool-icon publish-answer" type="button" aria-label={publishLabel} data-link-tooltip={publishLabel}
        onClick={() => { if (message.issue && message.id) actions.publish?.(message.issue.id, message.id, message.text) }}>
        <BookmarkPlus aria-hidden="true" />
      </button>}
    {time && <time dateTime={message.completedAt ?? undefined} data-link-tooltip={time.title} aria-label={time.title} data-time={time.text} />}
  </div>
}

interface PreviewRenderContext {
  readonly code: string
  readonly language: string
  readonly user: boolean
  readonly nested: boolean
  readonly Markdown: MarkdownComponent
}

interface ReplyRenderContext {
  readonly message: WorkRenderMessage
  readonly text: string
  readonly user: boolean
  readonly streaming: boolean
  readonly lineBreaks: boolean
  readonly actions?: WorkMessageActions
  readonly Markdown: MarkdownComponent
}

interface WrapContext {
  readonly cwd?: string
}

const workConversationMessage = createConversationMessage({
  components: {
    a: Link,
    code: InlineCode,
    table: MarkdownTable,
    img: Image,
  },
  cacheChars: __MARKDOWN_CACHE_CHARS__,
  entryOverhead: __MARKDOWN_ENTRY_OVERHEAD__,
  transformTree: linkProseFiles,
  renderPreview({ code, language, user, nested, Markdown }: PreviewRenderContext) {
    if (language === 'mermaid') return <Diagram code={code} />
    if (!user && !nested && /^(?:md|markdown)$/i.test(language)) {
      return <div className="chat-markdown"><Markdown text={maskMarkdownFrontmatter(code)} nested /></div>
    }
    return undefined
  },
  renderCodeBlock: (props: CodeBlockProps) => <CodeBlock {...props} />,
  renderReply: ({ message, text, user, streaming, lineBreaks, actions, Markdown }: ReplyRenderContext) => (
    <Reply text={text} user={user} streaming={streaming} lineBreaks={lineBreaks}
      published={message.role === 'visual'} reveal={actions?.reveal} Markdown={Markdown} />
  ),
  renderAssistantActions: (props: {
    readonly message: WorkRenderMessage
    readonly actions?: WorkMessageActions
    readonly bodyRef: RefObject<HTMLDivElement | null>
  }) => <ResponseActions {...props} />,
  renderUserActions: (props: {
    readonly message: WorkRenderMessage
    readonly actions?: WorkMessageActions
    readonly copyTextValue: string
  }) => <UserActions {...props} />,
  formatUserCopy: copyableDraftText,
  wrapContent: (content: ReactNode, { cwd = '' }: WrapContext) => <Directory.Provider value={cwd}>{content}</Directory.Provider>,
})

const { Markdown, MessageBoundary } = workConversationMessage
export const MessageBody = workConversationMessage.MessageBody
export const mountMessage = workConversationMessage.mountMessage

export function FileMarkdown({ text, cwd }: { readonly text: string; readonly cwd: string }) {
  return <MessageBoundary text={text}><Directory.Provider value={cwd}>
    <Markdown text={maskMarkdownFrontmatter(text)} />
  </Directory.Provider></MessageBoundary>
}
