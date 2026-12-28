import React, { Component, createContext, memo, useContext, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Info, Lightbulb, MessageSquareWarning, OctagonAlert, Star, TriangleAlert } from 'lucide-react'
import { t, useLocale } from '../i18n.js'
import { copyText } from './actions.js'
import { createMarkdownRenderer, preserveBreaks, splitMarkdownBlocks } from './algorithms/markdown-blocks.js'
import { handleMarkdownFragmentClick } from '../work/markdown/algorithms/t3/markdownFragments.ts'
import { hastPlainTextDeep } from '../work/markdown/algorithms/t3/markdownHast.logic.ts'
import { extractFenceLanguage, extractFenceTitle, extractPreCodeMeta, isClosedCodeFence } from '../work/markdown/algorithms/t3/codeFence.ts'
import { CodeBlock } from '../work/markdown/code-block.jsx'
import { MarkdownTable } from '../work/markdown/table.jsx'

export { copyText } from './actions.js'
export { splitMarkdownBlocks } from './algorithms/markdown-blocks.js'

export function CopyButton({ text, titleKey = 'message.copyReply', className = 'copy-reply' }) {
  useLocale()
  const [status, setStatus] = useState('')
  const timer = useRef()
  useEffect(() => () => clearTimeout(timer.current), [])
  async function copy() {
    setStatus(await copyText(text) ? 'copied' : 'failed')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setStatus(''), 1200)
  }
  const label = status === 'copied' ? t('message.copied') : status === 'failed' ? t('message.copyFailed') : t(titleKey)
  return <button className={'tool-icon ' + className} type="button" aria-label={label} data-link-tooltip={label} onClick={copy}>
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={status === 'copied' ? 'M4 12l5 5L20 6' : status ? 'M5 5l14 14M5 19L19 5' : 'M9 9h12v12H9zM15 6V3H3v12h3'} />
    </svg>
  </button>
}

export const BlockContext = createContext(null)

export const ALERT_META = {
  note: ['message.alert.note', Info],
  tip: ['message.alert.tip', Lightbulb],
  important: ['message.alert.important', MessageSquareWarning],
  warning: ['message.alert.warning', TriangleAlert],
  caution: ['message.alert.caution', OctagonAlert],
  insight: ['message.alert.insight', Star],
}

export function Quote({ children, node, dir }) {
  useLocale()
  const kind = node?.properties?.dataAlert
  if (!Object.hasOwn(ALERT_META, kind)) return <blockquote dir={dir}>{children}</blockquote>
  const [labelKey, Icon] = ALERT_META[kind]
  return <blockquote dir={dir} data-alert={kind}>
    <div className="alert-title"><Icon aria-hidden="true" />{t(labelKey)}</div>{children}
  </blockquote>
}

export class MessageBoundary extends Component {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    return this.state.failed ? <div className="markdown-fallback">{this.props.text}</div> : this.props.children
  }
}

export function formatMessageTime(value) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return undefined
  const now = new Date()
  const day = now.toDateString() !== date.toDateString()
  return {
    text: date.toLocaleString(undefined, {
      ...(day && { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit',
    }),
    title: date.toLocaleString(),
  }
}

function DefaultLink({ href, children, id, 'data-footnote-ref': ref, 'data-footnote-backref': back }) {
  if (href?.startsWith('#')) {
    return <a href={href} id={id} data-footnote-ref={ref} data-footnote-backref={back}
      onClick={event => handleMarkdownFragmentClick(event, href)}>{children}</a>
  }
  if (href && /^https?:\/\//i.test(href)) {
    return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  }
  return <>{children}</>
}

function DefaultImage({ src, alt, node }) {
  useLocale()
  const original = node?.properties?.dataLightSrc || src
  const name = alt || node?.properties?.dataMarkdownTitle || t('message.imageFallback')
  if (/^data:image\/(?:png|gif|webp|jpeg);base64,[a-z\d+/]+=*$/i.test(original || '')) {
    return <span className="markdown-image"><img src={original} alt={name} /></span>
  }
  return <span>{name}</span>
}

function DefaultAssistantActions({ message }) {
  const time = formatMessageTime(message.completedAt)
  return <div className="response-actions">
    <CopyButton text={message.text} />
    {time && <time dateTime={message.completedAt} data-link-tooltip={time.title} aria-label={time.title} data-time={time.text} />}
  </div>
}

function DefaultUserActions({ copyTextValue }) {
  return <div className="user-actions">
    {copyTextValue && <CopyButton text={copyTextValue} titleKey="message.copyMessage" className="copy-message" />}
  </div>
}

export function createConversationMessage({
  components: customComponents = {},
  cacheChars,
  entryOverhead,
  transformTree,
  renderCodeBlock,
  renderPreview,
  renderReply,
  renderAssistantActions = DefaultAssistantActions,
  renderUserActions = DefaultUserActions,
  formatUserCopy = text => (typeof text === 'string' ? text : ''),
  wrapContent,
} = {}) {
  function Pre({ node, children }) {
    const { text, streaming, nested, user } = useContext(BlockContext)
    const child = node.children[0]
    if (child?.tagName !== 'code' || node.children.length !== 1) return <pre>{children}</pre>
    const code = hastPlainTextDeep(child)
    const language = extractFenceLanguage(child.properties.className?.join(' '))
    const title = extractFenceTitle(extractPreCodeMeta(node))
    const incomplete = streaming && !isClosedCodeFence(node, text, code)
    const preview = renderPreview?.({ code, language, title, user, nested, Markdown })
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
    input: ({ checked }) => <input type="checkbox" checked={!!checked} readOnly disabled />,
    ...customComponents,
    pre: customComponents.pre ?? Pre,
  }, { cacheChars, entryOverhead, transformTree })

  const Source = memo(function Source({ text, user, streaming, breaks, nested }) {
    return <BlockContext.Provider value={{ text, streaming, nested, user }}>
      {render(text, user, breaks, !streaming)}
    </BlockContext.Provider>
  })

  function Markdown({ text, user = false, streaming = false, nested = false, lineBreaks = false }) {
    // Retain streamed blocks when the turn ends so selections and wrap settings survive.
    const streamed = useRef(false)
    if (streaming) streamed.current = true
    const blocks = streamed.current && !user ? splitMarkdownBlocks(text) ?? [text] : [text]
    const breaks = lineBreaks || preserveBreaks(text, user)
    return blocks.map((source, i) => <Source key={i} text={source} breaks={breaks} user={user}
      nested={nested} streaming={streaming && i === blocks.length - 1} />)
  }

  function MessageBody({ message, cwd, streaming = false, lineBreaks = false, actions, readOnly = false }) {
    const body = useRef(null)
    const { role, text } = message
    const user = role === 'user'
    const assistant = role === 'assistant' && !readOnly
    const showActions = assistant && !streaming && !lineBreaks && !message.hideMeta && text.trim()
    const userCopy = user && !readOnly && !lineBreaks ? formatUserCopy(text) : ''
    const showUserActions = user && !readOnly && !lineBreaks && Boolean(userCopy || (actions?.correct && text.trim()))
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
  function mountMessage(row, { lineBreaks = false, actions } = {}) {
    const root = createRoot(row)
    return {
      update(message, streaming, cwd) {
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
