import React, { createContext, memo, useContext, useState } from 'react'
import { BookmarkPlus, GitFork, Pencil, RotateCw, Reply as ReplyIcon } from 'lucide-react'
import { copyableDraftText, decodeDraft, fileName } from '../../../work/algorithms/composer.js'
import { citationParts } from '../../../work/algorithms/citations.js'
import { t, useLocale } from '../../i18n.js'
import { CopyButton, createConversationMessage } from '../../conversation/markdown.jsx'
import { responseLabel, responseTime } from '../algorithms/response.js'
import { fileHref } from '../composer-files.js'
import { destination, imageSource, linkProseFiles, referenceHref } from './algorithms/destination.js'
import { handleMarkdownFragmentClick } from './algorithms/t3/markdownFragments.ts'
import { maskMarkdownFrontmatter } from './algorithms/t3/prose.ts'
import { CodeBlock } from './code-block.jsx'
import { Diagram, Preview } from './diagram.jsx'
import { MarkdownTable } from './table.jsx'
import { FileIcon } from './file-icon.jsx'
import { splitVisualBlocks } from './algorithms/visual-blocks.js'
import { VisualFrame } from './visual-frame.jsx'

const Directory = createContext('')

function Link({ href, children, id, 'data-footnote-ref': ref, 'data-footnote-backref': back }) {
  useLocale()
  const cwd = useContext(Directory)
  if (href?.startsWith('#')) {
    return <a href={href} id={id} data-footnote-ref={ref} data-footnote-backref={back}
      onClick={event => handleMarkdownFragmentClick(event, href)}>{children}</a>
  }
  const target = destination(href, cwd)
  if (!target) return <>{children}</>
  const ports = window.webkit?.messageHandlers
  if (!(target.path ? ports?.workFiles : ports?.workBrowser)) {
    const plugin = t(target.path ? 'message.pluginFiles' : 'message.pluginBrowser')
    return <span data-link-tooltip={t('message.pluginDisabled', { target: target.path || target.href, plugin })}>{children}</span>
  }
  return <a href={target.href} data-link-tooltip={target.path || target.href} data-line={target.line}
    className={target.path ? 'chat-markdown-file-link' : undefined}>{target.path && <FileIcon path={target.path} />}{children}</a>
}

function InlineCode({ children, node }) {
  const cwd = useContext(Directory)
  const text = typeof children === 'string' ? children : ''
  const href = node.properties.dataInlineCode !== undefined && referenceHref(text)
  const file = href && destination(href, cwd)
  return file
    ? <Link href={href}>{file.path ? text.split('/').at(-1) || text : text}</Link>
    : <code>{children}</code>
}

function Image({ src, alt, node }) {
  useLocale()
  const cwd = useContext(Directory)
  const [failed, setFailed] = useState(null)
  const [retry, retryViewed] = useState(null)
  const [expanded, setExpanded] = useState(false)
  const original = node?.properties.dataLightSrc || src
  const name = alt || node?.properties.dataMarkdownTitle || t('message.imageFallback')
  const inline = /^data:image\/(?:png|gif|webp|jpeg);base64,[a-z\d+/]+=*$/i.test(original)
  const target = inline ? null : destination(original, cwd)
  const sidebar = target?.path && window.webkit?.messageHandlers?.workFiles
  const image = inline ? original : sidebar ? imageSource(target.href, retry === target.href) : null
  function unavailable() {
    // A reply can reuse a screenshot the CLI opened in the macOS temp directory.
    if (sidebar && retry !== target.href && !target.path.startsWith(cwd + '/')) retryViewed(target.href)
    else setFailed(image)
  }
  if (!image || failed === image) {
    return target ? <Link href={target.href}>{name}</Link> : <span>{name}</span>
  }
  return <>
    <button type="button" className="markdown-image" data-preview-href={sidebar ? target.href : undefined}
      aria-label={t(sidebar ? 'message.openInSidebar' : 'message.zoomImage', { name })} onClick={sidebar ? undefined : () => setExpanded(true)}>
      <img src={image} alt={name} onError={unavailable} />
    </button>
    {expanded && <Preview src={image} alt={name} close={() => setExpanded(false)} />}
  </>
}

function CitationCard({ citation, reveal }) {
  useLocale()
  const flat = value => value.replace(/\s+/g, ' ')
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

const Reply = memo(function Reply({ text, streaming, user, lineBreaks, published, reveal, Markdown }) {
  useLocale()
  // Parse a document before Words can strip its head or turn indented CSS into code.
  const enabled = !user && !lineBreaks && window.webkit?.messageHandlers?.workVisual
  const parts = enabled && splitVisualBlocks(text, streaming)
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

function UserActions({ message, actions, copyTextValue }) {
  useLocale()
  return <div className="user-actions">
    {copyTextValue && <CopyButton text={copyTextValue} titleKey="message.copyMessage" className="copy-message" />}
    {actions?.correct &&
      <button className="tool-icon" type="button" aria-label={t('message.correct')} data-link-tooltip={t('message.correctTooltip')}
        disabled={message.forking} aria-busy={message.forking} onClick={() => actions.correct(message.id)}>
        <Pencil aria-hidden="true" />
      </button>}
  </div>
}

function ResponseActions({ message, actions, bodyRef }) {
  useLocale()
  const time = responseTime(message.completedAt)
  const publishLabel = message.issue && t('message.publishToIssue', { id: message.issue.id, title: message.issue.title })
  return <div className="response-actions">
    {actions && message.retry &&
      <button className="tool-icon retry-reply" type="button" disabled={message.retry !== 'ready'}
        onClick={() => actions.retry(message.turnId)} data-link-tooltip={t('message.retryTooltip')}>
        <RotateCw aria-hidden="true" />{t('message.retry')}
      </button>}
    <CopyButton text={message.text} />
    {actions && message.forkable &&
      <button className="tool-icon" type="button" aria-label={t('message.fork')} data-link-tooltip={t('message.fork')}
        disabled={message.forking} aria-busy={message.forking} onClick={() => actions.fork(message.id)}>
        <GitFork aria-hidden="true" />
      </button>}
    {actions && message.status !== 'continuation' &&
      <button className="tool-icon" type="button" aria-label={t('message.reply')} data-link-tooltip={t('message.reply')}
        onClick={() => actions.reply(message, bodyRef.current)}>
        <ReplyIcon aria-hidden="true" />
      </button>}
    {message.issue && actions?.publish &&
      <button className="tool-icon publish-answer" type="button" aria-label={publishLabel} data-link-tooltip={publishLabel}
        onClick={() => actions.publish(message.issue.id, message.id, message.text)}>
        <BookmarkPlus aria-hidden="true" />
      </button>}
    {time && <time dateTime={message.completedAt} data-link-tooltip={time.title} aria-label={time.title} data-time={time.text} />}
  </div>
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
  renderPreview({ code, language, user, nested, Markdown }) {
    if (language === 'mermaid') return <Diagram code={code} />
    if (!user && !nested && /^(?:md|markdown)$/i.test(language)) {
      return <div className="chat-markdown"><Markdown text={maskMarkdownFrontmatter(code)} nested /></div>
    }
    return undefined
  },
  renderCodeBlock: props => <CodeBlock {...props} />,
  renderReply: ({ message, text, user, streaming, lineBreaks, actions, Markdown }) => (
    <Reply text={text} user={user} streaming={streaming} lineBreaks={lineBreaks}
      published={message.role === 'visual'} reveal={actions?.reveal} Markdown={Markdown} />
  ),
  renderAssistantActions: props => <ResponseActions {...props} />,
  renderUserActions: props => <UserActions {...props} />,
  formatUserCopy: copyableDraftText,
  wrapContent: (content, { cwd }) => <Directory.Provider value={cwd}>{content}</Directory.Provider>,
})

const { Markdown, MessageBoundary } = workConversationMessage
export const MessageBody = workConversationMessage.MessageBody
export const mountMessage = workConversationMessage.mountMessage

export function FileMarkdown({ text, cwd }) {
  return <MessageBoundary text={text}><Directory.Provider value={cwd}>
    <Markdown text={maskMarkdownFrontmatter(text)} />
  </Directory.Provider></MessageBoundary>
}
