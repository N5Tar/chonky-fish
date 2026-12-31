import type { Element, Root } from 'hast'
import type { Components } from 'hast-util-to-jsx-runtime'
import { Info, Lightbulb, MessageSquareWarning, OctagonAlert, Star, TriangleAlert, type LucideIcon } from 'lucide-react'
import React, { Component, createContext, memo, useCallback, useContext, useRef, useState, type ComponentType, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { t, useLocale } from '../i18n.ts'
import { extractFenceLanguage, extractFenceTitle, extractPreCodeMeta, isClosedCodeFence } from '../work/markdown/algorithms/t3/codeFence.ts'
import { handleMarkdownFragmentClick } from '../work/markdown/algorithms/t3/markdownFragments.ts'
import { hastPlainTextDeep } from '../work/markdown/algorithms/t3/markdownHast.logic.ts'
import { CodeBlock } from '../work/markdown/code-block.tsx'
import { MarkdownTable } from '../work/markdown/table.tsx'
import { copyText } from './actions.ts'
import { createMarkdownRenderer, preserveBreaks, splitMarkdownBlocks } from './algorithms/markdown-blocks.ts'

export { copyText } from './actions.ts'
export { splitMarkdownBlocks } from './algorithms/markdown-blocks.ts'

export interface CopyButtonProps {
  readonly text: string
  readonly titleKey?: string
  readonly className?: string
}

export function CopyButton({ text, titleKey = 'message.copyReply', className = 'copy-reply' }: CopyButtonProps) {
  useLocale()
  const [status, setStatus] = useState<'' | 'copied' | 'failed'>('')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lifecycle = useRef({ alive: false, seq: 0 })
  const stop = useCallback(() => {
    lifecycle.current.alive = false
    lifecycle.current.seq++
    clearTimeout(timer.current)
    timer.current = undefined
  }, [])
  const buttonRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node) {
      stop()
      return
    }
    lifecycle.current.alive = true
    return stop
  }, [stop])
  async function copy() {
    const seq = ++lifecycle.current.seq
    const copied = await copyText(text)
    if (!lifecycle.current.alive || lifecycle.current.seq !== seq) return
    setStatus(copied ? 'copied' : 'failed')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = undefined
      if (lifecycle.current.alive && lifecycle.current.seq === seq) setStatus('')
    }, 1200)
  }
  const label = status === 'copied' ? t('message.copied') : status === 'failed' ? t('message.copyFailed') : t(titleKey)
  return <button ref={buttonRef} className={'tool-icon ' + className} type="button" aria-label={label} data-link-tooltip={label} onClick={copy}>
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={status === 'copied' ? 'M4 12l5 5L20 6' : status ? 'M5 5l14 14M5 19L19 5' : 'M9 9h12v12H9zM15 6V3H3v12h3'} />
    </svg>
  </button>
}

export interface BlockContextValue {
  readonly text: string
  readonly streaming: boolean
  readonly nested: boolean
  readonly user: boolean
}

export const BlockContext = createContext<BlockContextValue | null>(null)

export type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution' | 'insight'

export const ALERT_META: Readonly<Record<AlertKind, readonly [string, LucideIcon]>> = {
  note: ['message.alert.note', Info],
  tip: ['message.alert.tip', Lightbulb],
  important: ['message.alert.important', MessageSquareWarning],
  warning: ['message.alert.warning', TriangleAlert],
  caution: ['message.alert.caution', OctagonAlert],
  insight: ['message.alert.insight', Star],
}

const isAlertKind = (value: string): value is AlertKind => Object.hasOwn(ALERT_META, value)

export interface QuoteProps {
  readonly children?: ReactNode
  readonly node?: Element
  readonly dir?: string
}

export function Quote({ children, node, dir }: QuoteProps) {
  useLocale()
  const kind = node?.properties?.dataAlert
  if (typeof kind !== 'string' || !isAlertKind(kind)) return <blockquote dir={dir}>{children}</blockquote>
  const [labelKey, Icon] = ALERT_META[kind]
  return <blockquote dir={dir} data-alert={kind}>
    <div className="alert-title"><Icon aria-hidden="true" />{t(labelKey)}</div>{children}
  </blockquote>
}

export interface MessageBoundaryProps {
  readonly text: string
  readonly children?: ReactNode
}

interface MessageBoundaryState {
  readonly failed: boolean
}

export class MessageBoundary extends Component<MessageBoundaryProps, MessageBoundaryState> {
  state: MessageBoundaryState = { failed: false }
  static getDerivedStateFromError(): MessageBoundaryState {
    return { failed: true }
  }
  render() {
    return this.state.failed ? <div className="markdown-fallback">{this.props.text}</div> : this.props.children
  }
}

export interface MessageTime {
  readonly text: string
  readonly title: string
}

export function formatMessageTime(value: string | number | Date | null | undefined): MessageTime | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return undefined
  const now = new Date()
  const day = now.toDateString() !== date.toDateString()
  return {
    text: date.toLocaleString(undefined, {
      ...(day && { month: 'short', day: 'numeric' }),
      hour: 'numeric',
      minute: '2-digit',
    }),
    title: date.toLocaleString(),
  }
}

interface DefaultLinkProps {
  readonly href?: string
  readonly children?: ReactNode
  readonly id?: string
  readonly 'data-footnote-ref'?: string | number
  readonly 'data-footnote-backref'?: string | number
}

function DefaultLink({ href, children, id, 'data-footnote-ref': ref, 'data-footnote-backref': back }: DefaultLinkProps) {
  if (href?.startsWith('#')) {
    return <a href={href} id={id} data-footnote-ref={ref} data-footnote-backref={back}
      onClick={event => handleMarkdownFragmentClick(event, href)}>{children}</a>
  }
  if (href && /^https?:\/\//i.test(href)) {
    return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  }
  return <>{children}</>
}

interface DefaultImageProps {
  readonly src?: string
  readonly alt?: string
  readonly node?: Element
}

function DefaultImage({ src, alt, node }: DefaultImageProps) {
  useLocale()
  const lightSrc = node?.properties?.dataLightSrc
  const original = typeof lightSrc === 'string' ? lightSrc : src
  const titleProp = node?.properties?.dataMarkdownTitle
  const name = alt || (typeof titleProp === 'string' ? titleProp : '') || t('message.imageFallback')
  if (/^data:image\/(?:png|gif|webp|jpeg);base64,[a-z\d+/]+=*$/i.test(original || '')) {
    return <span className="markdown-image"><img src={original} alt={name} /></span>
  }
  return <span>{name}</span>
}

export interface ConversationMessageBase {
  readonly id?: string
  readonly role: string
  readonly text: string
  readonly hideMeta?: boolean
  readonly completedAt?: string | null
  readonly issue?: { readonly id: number }
}

export interface ConversationActionsLike {
  readonly correct?: unknown
}

function DefaultAssistantActions({ message }: { readonly message: ConversationMessageBase }) {
  const time = formatMessageTime(message.completedAt)
  return <div className="response-actions">
    <CopyButton text={message.text} />
    {time && <time dateTime={message.completedAt ?? undefined} data-link-tooltip={time.title} aria-label={time.title} data-time={time.text} />}
  </div>
}

function DefaultUserActions({ copyTextValue }: { readonly copyTextValue: string }) {
  return <div className="user-actions">
    {copyTextValue && <CopyButton text={copyTextValue} titleKey="message.copyMessage" className="copy-message" />}
  </div>
}

export interface ConversationMarkdownProps {
  readonly text: string
  readonly user?: boolean
  readonly streaming?: boolean
  readonly nested?: boolean
  readonly lineBreaks?: boolean
}

export type ConversationMarkdownComponent = ComponentType<ConversationMarkdownProps>

export interface ConversationMessageBodyProps<
  TMessage extends ConversationMessageBase = ConversationMessageBase,
  TActions = ConversationActionsLike,
> {
  readonly message: TMessage
  readonly cwd?: string
  readonly streaming?: boolean
  readonly lineBreaks?: boolean
  readonly actions?: TActions
  readonly readOnly?: boolean
}

export interface MountMessageOptions<TActions = ConversationActionsLike> {
  readonly lineBreaks?: boolean
  readonly actions?: TActions
}

export interface MountedMessageHandle<TMessage extends ConversationMessageBase = ConversationMessageBase> {
  update(message: TMessage, streaming?: boolean, cwd?: string): void
  dispose(): void
}

export interface ConversationMessageOptions<
  TMessage extends ConversationMessageBase = ConversationMessageBase,
  TActions = ConversationActionsLike,
> {
  readonly components?: Partial<Components>
  readonly cacheChars?: number
  readonly entryOverhead?: number
  readonly transformTree?: (tree: Root) => void
  readonly renderCodeBlock?: (props: {
    readonly code: string
    readonly language: string
    readonly title: string | null
    readonly streaming: boolean
    readonly preview: ReactNode
  }) => ReactNode
  readonly renderPreview?: (props: {
    readonly code: string
    readonly language: string
    readonly title: string | null
    readonly user: boolean
    readonly nested: boolean
    readonly Markdown: ConversationMarkdownComponent
  }) => ReactNode
  readonly renderReply?: (props: {
    readonly message: TMessage
    readonly text: string
    readonly user: boolean
    readonly streaming: boolean
    readonly lineBreaks: boolean
    readonly actions?: TActions
    readonly Markdown: ConversationMarkdownComponent
  }) => ReactNode
  readonly renderAssistantActions?: (props: {
    readonly message: TMessage
    readonly actions?: TActions
    readonly bodyRef: RefObject<HTMLDivElement | null>
  }) => ReactNode
  readonly renderUserActions?: (props: {
    readonly message: TMessage
    readonly actions?: TActions
    readonly copyTextValue: string
    readonly bodyRef: RefObject<HTMLDivElement | null>
  }) => ReactNode
  readonly formatUserCopy?: (text: string) => string
  readonly wrapContent?: (content: ReactNode, context: { readonly cwd?: string; readonly message: TMessage; readonly streaming: boolean }) => ReactNode
}

function classNameProperty(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.join(' ')
  return typeof value === 'string' ? value : undefined
}

const hasCorrectAction = (actions: unknown): boolean =>
  typeof actions === 'object' && actions !== null && 'correct' in actions && Boolean(actions.correct)

export function createConversationMessage<
  TMessage extends ConversationMessageBase = ConversationMessageBase,
  TActions = ConversationActionsLike,
>({
  components: customComponents = {},
  cacheChars,
  entryOverhead,
  transformTree,
  renderCodeBlock,
  renderPreview,
  renderReply,
  renderAssistantActions = DefaultAssistantActions,
  renderUserActions = DefaultUserActions,
  formatUserCopy = (text: string) => (typeof text === 'string' ? text : ''),
  wrapContent,
}: ConversationMessageOptions<TMessage, TActions> = {}) {
  function Pre({ node, children }: { readonly node?: Element; readonly children?: ReactNode }) {
    const context = useContext(BlockContext)
    const child = node?.children[0]
    if (!context || !node || child?.type !== 'element' || child.tagName !== 'code' || node.children.length !== 1) {
      return <pre>{children}</pre>
    }
    const code = hastPlainTextDeep(child)
    const language = extractFenceLanguage(classNameProperty(child.properties?.className))
    const title = extractFenceTitle(extractPreCodeMeta(node))
    const incomplete = context.streaming && !isClosedCodeFence(node, context.text, code)
    const preview = renderPreview?.({ code, language, title, user: context.user, nested: context.nested, Markdown })
    if (renderCodeBlock) {
      return renderCodeBlock({ code, language, title, streaming: incomplete, preview })
    }
    return <CodeBlock code={code} language={language} title={title} streaming={incomplete} preview={preview} />
  }

  const render = createMarkdownRenderer({
    a: DefaultLink,
    img: DefaultImage,
    table: MarkdownTable,
    blockquote: Quote,
    source: () => null,
    input: ({ checked }: { readonly checked?: boolean }) => <input type="checkbox" checked={Boolean(checked)} readOnly disabled />,
    ...customComponents,
    pre: customComponents.pre ?? Pre,
  }, { cacheChars, entryOverhead, transformTree })

  const Source = memo(function Source({
    text,
    user,
    streaming,
    breaks,
    nested,
  }: {
    readonly text: string
    readonly user: boolean
    readonly streaming: boolean
    readonly breaks: boolean
    readonly nested: boolean
  }) {
    return <BlockContext.Provider value={{ text, streaming, nested, user }}>
      {render(text, user, breaks, !streaming)}
    </BlockContext.Provider>
  })

  function Markdown({ text, user = false, streaming = false, nested = false, lineBreaks = false }: ConversationMarkdownProps) {
    // Retain streamed blocks when the turn ends so selections and wrap settings survive.
    const streamed = useRef(false)
    if (streaming) streamed.current = true
    const blocks = streamed.current && !user ? splitMarkdownBlocks(text) ?? [text] : [text]
    const breaks = lineBreaks || preserveBreaks(text, user)
    return blocks.map((source, i) => <Source key={i} text={source} breaks={breaks} user={user}
      nested={nested} streaming={streaming && i === blocks.length - 1} />)
  }

  function MessageBody({
    message,
    cwd,
    streaming = false,
    lineBreaks = false,
    actions,
    readOnly = false,
  }: ConversationMessageBodyProps<TMessage, TActions>) {
    const body = useRef<HTMLDivElement | null>(null)
    const { role, text } = message
    const user = role === 'user'
    const assistant = role === 'assistant' && !readOnly
    const showActions = assistant && !streaming && !lineBreaks && !message.hideMeta && text.trim().length > 0
    const userCopy = user && !readOnly && !lineBreaks ? formatUserCopy(text) : ''
    const showUserActions = user && !readOnly && !lineBreaks && Boolean(userCopy || (hasCorrectAction(actions) && text.trim()))
    const inner = renderReply
      ? renderReply({ message, text, user, streaming, lineBreaks, actions, Markdown })
      : <Markdown text={text} user={user} streaming={streaming} lineBreaks={lineBreaks} />
    const content = wrapContent ? wrapContent(inner, { cwd, message, streaming }) : inner
    return <>
      <div ref={body} className={user ? 'body chat-markdown user-message-markdown' : 'body chat-markdown'}
        data-streaming={streaming ? '' : undefined}
        data-assistant-citation-source={assistant && actions ? message.id : undefined}
        data-publish-issue={assistant && actions ? message.issue?.id : undefined}>
        <MessageBoundary text={text}>{content}</MessageBoundary>
      </div>
      {showActions && renderAssistantActions({ message, actions, bodyRef: body })}
      {showUserActions && renderUserActions({ message, actions, copyTextValue: userCopy, bodyRef: body })}
    </>
  }

  // The timeline measures scroll anchors immediately after reconciling each reply.
  function mountMessage(row: HTMLElement, { lineBreaks = false, actions }: MountMessageOptions<TActions> = {}): MountedMessageHandle<TMessage> {
    const root = createRoot(row)
    return {
      update(message: TMessage, streaming?: boolean, cwd?: string) {
        flushSync(() => root.render(<MessageBody message={message} cwd={cwd} streaming={streaming}
          lineBreaks={lineBreaks} actions={actions} />))
      },
      dispose: () => root.unmount(),
    }
  }

  return { Markdown, MessageBody, mountMessage, Quote, Pre, MessageBoundary }
}

const defaultConversationMessage = createConversationMessage()
export const Markdown = defaultConversationMessage.Markdown
export const MessageBody = defaultConversationMessage.MessageBody
export const mountMessage = defaultConversationMessage.mountMessage
