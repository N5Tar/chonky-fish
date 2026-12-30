import { driverOf } from '../../work/algorithms/provider-settings.js'
import { currentLocale, t } from '../i18n.js'
import { resolveAgentGroupRoster, resolveAgentPersona } from './algorithms/agent-persona.js'
import { element } from './elements.js'
import { icon } from './activity.js'

const byId = id => document.getElementById(id)
const SVG = 'http://www.w3.org/2000/svg'
const AGENT_STATUSES = new Set(['completed', 'failed', 'cancelled', 'running', 'unknown'])
const nameOf = item => item.agentHistory ? item.summary || t('agent.defaultName') : item.title || t('agent.defaultName')
const display = name => name.replace(/^\/root\//, '') || name
const statusOf = item => AGENT_STATUSES.has(item.status) ? t('agent.status.' + item.status) : ''

const ROLE_PATHS = {
  coding: ['m5.5 4.5-3 3.5 3 3.5', 'm10.5 4.5 3 3.5-3 3.5'],
  ui: ['M8 2.2 9.4 6.2 13.5 7.5 9.4 8.8 8 12.8 6.6 8.8 2.5 7.5 6.6 6.2Z'],
  review: ['M10.4 10.4 13.5 13.5'],
  research: ['m10.3 5.7-1.4 3.2-3.2 1.4 1.4-3.2Z'],
  test: ['M6 2.5h4', 'M7 2.5v3.7L3.8 11.8a1.2 1.2 0 0 0 1 1.7h6.4a1.2 1.2 0 0 0 1-1.7L9 6.2V2.5'],
  ops: ['M9.2 2.2 4.4 8.7h3.5l-1.1 5.1 4.8-6.5H8.1Z'],
}

function glyphSvg(viewBox, paths, circles = []) {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('aria-hidden', 'true')
  for (const c of circles) {
    const circle = document.createElementNS(SVG, 'circle')
    for (const [k, v] of Object.entries(c)) circle.setAttribute(k, String(v))
    svg.append(circle)
  }
  for (const d of paths) {
    const path = document.createElementNS(SVG, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

function moodOf(status) {
  if (status === 'running') {
    const mood = element('span', '', 'agent-mood is-thinking')
    mood.setAttribute('aria-hidden', 'true')
    const bubble = element('span', '', 'agent-think-bubble')
    bubble.append(element('i'), element('i'), element('i'))
    mood.append(bubble)
    return mood
  }
  if (status === 'completed') {
    const mood = element('span', '', 'agent-mood is-sparkle')
    mood.setAttribute('aria-hidden', 'true')
    mood.append(glyphSvg('0 0 16 16', ['M8 1.2 9.7 6.3 14.8 8 9.7 9.7 8 14.8 6.3 9.7 1.2 8 6.3 6.3Z']))
    return mood
  }
  if (status === 'failed') {
    const mood = element('span', '', 'agent-mood is-alert')
    mood.setAttribute('aria-hidden', 'true')
    mood.append(glyphSvg('0 0 16 16', ['M8 4.2v4.4'], [{ cx: 8, cy: 11.7, r: 0.95 }]))
    return mood
  }
  return null
}

function roleBadgeOf(role) {
  if (!role || !Object.hasOwn(ROLE_PATHS, role)) return null
  const badge = element('span', '', 'agent-role-badge')
  badge.dataset.role = role
  badge.setAttribute('aria-hidden', 'true')
  const circles = role === 'review' ? [{ cx: 7.2, cy: 7.2, r: 4.1 }] :
    role === 'research' ? [{ cx: 8, cy: 8, r: 5.5 }] : []
  badge.append(glyphSvg('0 0 16 16', ROLE_PATHS[role], circles))
  return badge
}

function portraitOf(persona, status, size = 'hero', { peerSame = false } = {}) {
  const stage = element('span', '', 'agent-stage is-' + size)
  stage.dataset.character = persona.character
  stage.dataset.status = status || ''
  stage.dataset.variant = String(persona.variant)
  if (persona.role) stage.dataset.role = persona.role
  if (peerSame) stage.dataset.peer = 'same'
  stage.setAttribute('aria-hidden', 'true')
  stage.append(element('span', '', 'agent-aura'), element('span', '', 'agent-avatar-art'))
  const mood = moodOf(status)
  if (mood) stage.append(mood)
  const badge = size !== 'pane' ? roleBadgeOf(persona.role) : null
  if (badge) stage.append(badge)
  return stage
}

function stackOf(roster, groupStatus) {
  const wrap = element('span', '', 'agent-stack')
  wrap.dataset.status = groupStatus || ''
  if (roster.sameCharacter) wrap.dataset.sameCharacter = 'true'
  wrap.setAttribute('aria-hidden', 'true')
  const cluster = element('span', '', 'agent-stack-list')
  for (const member of roster.stack) {
    const chip = element('span', '', 'agent-stack-member')
    chip.dataset.character = member.persona.character
    chip.dataset.status = member.status || ''
    chip.dataset.variant = String(member.persona.variant)
    if (member.persona.role) chip.dataset.role = member.persona.role
    chip.append(element('span', '', 'agent-avatar-art'))
    cluster.append(chip)
  }
  if (roster.overflow > 0) {
    cluster.append(element('span', '+' + roster.overflow, 'agent-stack-more'))
  }
  wrap.append(cluster)
  const mood = moodOf(groupStatus)
  if (mood) wrap.append(mood)
  return wrap
}

function syncPaneAvatar(persona, status) {
  const pane = byId('agentPane')
  const slot = byId('agentAvatar')
  if (pane) {
    pane.dataset.character = persona.character
    pane.dataset.status = status || ''
  }
  if (!slot) return
  const key = [persona.character, status || '', persona.role || '', persona.variant].join('|')
  if (slot.dataset.signature === key) return
  slot.dataset.signature = key
  slot.dataset.character = persona.character
  slot.dataset.status = status || ''
  slot.dataset.variant = String(persona.variant)
  if (persona.role) slot.dataset.role = persona.role
  else delete slot.dataset.role
  const nodes = [element('span', '', 'agent-aura'), element('span', '', 'agent-avatar-art')]
  const mood = moodOf(status)
  if (mood) nodes.push(mood)
  slot.replaceChildren(...nodes)
}

function line(button, { name, subtitle, status, count, persona, visual, compact = false, peerSame = false }) {
  const subject = element('span', display(name), 'work-subject')
  subject.title = name
  const body = element('span', '', 'agent-copy')
  body.append(subject)
  if (subtitle) body.append(element('span', subtitle, 'agent-meta'))
  const state = element('span', count || statusOf({ status }), 'agent-status')
  state.dataset.status = status || ''
  const tail = element('span', '', 'agent-tail')
  tail.append(state, icon('arrow'))
  button.type = 'button'
  button.className = compact ? 'work-line agent-link is-child' : 'work-line agent-link is-head'
  button.dataset.character = persona.character
  button.dataset.status = status || ''
  button.dataset.variant = String(persona.variant)
  if (persona.role) button.dataset.role = persona.role
  else delete button.dataset.role
  if (peerSame) button.dataset.peer = 'same'
  else delete button.dataset.peer
  button.replaceChildren(visual || portraitOf(persona, status, compact ? 'child' : 'hero', { peerSame }), body, tail)
}

// One local parent message authorizes a read. No child id, composer or
// session-control callback is available in the side pane.
export function createAgentView(read, renderChild, providers, onOpen) {
  const pane = byId('agentPane'), feed = byId('agentFeed'), closeButton = byId('closeAgent')
  const note = byId('agentNote'), retry = byId('retryAgent')
  let active, owner

  function close(restore = true) {
    const trigger = active?.trigger
    trigger?.removeAttribute('aria-current')
    if (active) {
      clearTimeout(active.poll)
      for (const entry of active.entries.values()) entry.dispose?.()
    }
    active = null
    pane.hidden = true
    feed.replaceChildren()
    if (restore && trigger?.isConnected) trigger.focus({ preventScroll: true })
  }

  function paint(view, agent) {
    if (active !== view) return
    const status = agent?.status || view.item.status
    const persona = resolveAgentPersona(view.item, {
      fallbackProvider: view.item.agentInstanceId || view.item.provider,
      resolved: agent,
    })
    view.persona = persona
    syncPaneAvatar(persona, status)
    byId('agentName').textContent = display(agent?.name || nameOf(view.item))
    byId('agentState').textContent = statusOf(agent || view.item)
    byId('agentState').dataset.status = status
    const messages = agent?.messages ?? []
    const bottom = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 24
    const top = feed.scrollTop
    const loading = agent === undefined
    const failed = agent === null
    retry.hidden = !failed
    note.textContent = loading ? t('agent.loading') : failed ? t('agent.loadFailed') :
      !messages.length ? (agent.status === 'running' ? t('agent.waitingMessages') : t('agent.noHistory')) :
      agent.truncated ? t('agent.truncated') : ''
    note.hidden = !note.textContent
    if (agent) renderChild(feed, view, messages)
    feed.scrollTop = bottom ? feed.scrollHeight : top
  }

  async function refresh(view) {
    if (view.loading) return
    clearTimeout(view.poll)
    view.loading = true
    const item = view.item
    const agents = await read(item.id)
    if (view !== active) return
    view.loading = false
    if (view.item.agentRevision !== item.agentRevision || view.item.status !== item.status || view.item.agentAvatar !== item.agentAvatar) return refresh(view)
    if (agents?.length && item.agentHistory) {
      if (agents.length > 1) close(false)
      view.resolveHistory(agents)
      if (agents.length > 1) return
    }
    const resolved = agents === null ? null : agents[0] ?? { status: item.status, messages: [] }
    paint(view, resolved)
    if (resolved?.status === 'running' && !item.agentInstanceId && item.provider?.split('.')[0] === 'agy') {
      view.poll = setTimeout(() => { if (active === view) refresh(view) }, 5000)
    }
  }

  function open(trigger, item, resolveHistory, cached) {
    if (active?.trigger === trigger) return close()
    close(false)
    onOpen()
    const view = active = { item, trigger, resolveHistory, cached, entries: new Map(), open: new Map() }
    trigger.setAttribute('aria-current', 'true')
    const provider = item.agentInstanceId || item.provider || ''
    const providerLabel = providers[provider] || providers[driverOf(provider)] || ''
    byId('agentProvider').textContent = [providerLabel, item.agentModel].filter(Boolean).join(' · ')
    pane.hidden = false
    paint(view, cached)
    closeButton.focus({ preventScroll: true })
    if (!cached) refresh(view)
  }

  function card(position) {
    const row = element('article', '', 'message agent-group')
    const button = element('button')
    const list = element('div', '', 'agent-list')
    row.append(button, list)
    let items, key, known, signature
    function expand(value) {
      position.open.set(key, value)
      button.setAttribute('aria-expanded', String(value))
      row.classList.toggle('is-expanded', value)
      list.hidden = !value
    }
    function providerName(provider) {
      return providers[provider] || providers[driverOf(provider || '')] || ''
    }
    function draw() {
      const count = known?.length ?? items.length
      const first = items[0]
      const provider = first?.agentInstanceId || first?.provider
      const pName = providerName(provider)
      if (count === 1) {
        const resolved = known?.[0]
        const status = resolved?.status || first.status
        const persona = resolveAgentPersona(first, { fallbackProvider: provider, resolved })
        const baseSub = pName ? t('agent.providerSubagent', { provider: pName }) : t('agent.defaultName')
        const subtitle = [baseSub, persona.model].filter(Boolean).join(' · ')
        row.dataset.character = persona.character
        row.dataset.status = status || ''
        row.dataset.mode = 'single'
        row.classList.remove('is-expanded')
        line(button, {
          name: resolved?.name || nameOf(first),
          subtitle,
          status,
          persona,
        })
        button.setAttribute('aria-controls', 'agentPane')
        button.removeAttribute('aria-expanded')
        list.hidden = true
        return
      }
      const agents = known || items
      const live = agents.filter(a => a.status === 'running').length
      const done = agents.filter(a => a.status === 'completed').length
      const failed = agents.filter(a => a.status === 'failed').length
      const groupStatus = live ? 'running' : failed ? 'failed' : done === count ? 'completed' : ''
      const badge = live ? t('agent.runningCount', { count: live }) : failed ? t('agent.failedCount', { count: failed }) : t('agent.completedCount', { count: done })
      const rosterAgents = known
        ? known.map(agent => ({
          ...agent,
          ...(first?.agentInstanceId && !agent.agentInstanceId && { agentInstanceId: first.agentInstanceId }),
          ...(first?.agentModel && !agent.agentModel && { agentModel: first.agentModel }),
          ...(first?.agentRole && !agent.agentRole && { agentRole: first.agentRole }),
        }))
        : items
      const roster = resolveAgentGroupRoster(rosterAgents, { fallbackProvider: provider, maxAvatars: 3 })
      const providerLabels = [...new Set(agents.map(a => providerName(a.agentInstanceId || a.provider || provider)).filter(Boolean))]
      const summaryParts = [
        providerLabels.slice(0, 2).join(' · ') || pName,
        live && done ? t('agent.completedCount', { count: done }) : live ? t('agent.parallelRunning') : failed && done ? t('agent.completedCount', { count: done }) : t('agent.multipleSubagents'),
      ].filter(Boolean)
      row.dataset.character = roster.lead.character
      row.dataset.status = groupStatus || ''
      row.dataset.mode = 'group'
      line(button, {
        name: t('agent.groupTitle', { count }),
        subtitle: summaryParts.join(' · '),
        status: groupStatus,
        count: badge,
        persona: roster.lead,
        visual: stackOf(roster, groupStatus),
      })
      button.removeAttribute('aria-controls')
      if (active?.trigger === button) {
        button.removeAttribute('aria-current')
        position.open.set(key, true)
      }
      expand(position.open.get(key) ?? false)
      const mixedProviders = providerLabels.length > 1
      agents.forEach((agent, i) => {
        let entry = list.children[i]
        if (!entry) {
          entry = element('button')
          entry.setAttribute('aria-controls', 'agentPane')
          entry.addEventListener('click', () => open(entry, known ? items[0] : items[i], null, known?.[i]))
          list.append(entry)
        }
        const memberPersona = roster.members[i].persona
        const childProvider = providerName(agent.agentInstanceId || agent.provider || provider)
        const childMeta = (mixedProviders || memberPersona.model)
          ? [childProvider, memberPersona.model].filter(Boolean).join(' · ')
          : ''
        line(entry, {
          name: known ? agent.name || t('agent.defaultName') : nameOf(agent),
          subtitle: childMeta,
          status: agent.status,
          persona: memberPersona,
          compact: true,
          peerSame: roster.sameCharacter,
        })
        if (active && !known && active.item.id === agent.id) {
          active.trigger = entry
          entry.setAttribute('aria-current', 'true')
        }
      })
      while (list.children.length > count) list.lastChild.remove()
    }
    button.addEventListener('click', () => {
      if ((known?.length ?? items.length) > 1) return expand(list.hidden)
      open(button, items[0], agents => {
        known = agents
        if (agents.length > 1) position.open.set(key, true)
        draw()
        list.firstChild?.focus({ preventScroll: true })
      }, known?.[0])
    })
    return { row, update(group) {
      items = group.agents
      key = 'agents:' + group.id
      const next = JSON.stringify([currentLocale(), items.map(item => [item.id, item.status, item.provider,
        item.agentInstanceId, item.agentModel, item.agentRole || item.roleId || '', item.agentAvatar || '', nameOf(item)])])
      if (signature !== next) { signature = next; draw() }
    } }
  }

  closeButton.addEventListener('click', () => close())
  retry.addEventListener('click', () => { if (active) { paint(active); refresh(active) } })
  return { card, close, open, sync(thread) {
    if (owner !== thread?.id) { close(false); owner = thread?.id }
    if (!active) return
    const pending = thread.background?.find(item => item.id === active.item.id)
    const next = thread.messages.find(item => item.role === 'agent' && item.id === active.item.id) ??
      (pending && { ...active.item, agentRevision: pending.updatedAt })
    if (!next) return close(false)
    if (!active.cached && (next.agentRevision !== active.item.agentRevision || next.status !== active.item.status || next.agentAvatar !== active.item.agentAvatar)) {
      active.item = next
      refresh(active)
    }
  } }
}
