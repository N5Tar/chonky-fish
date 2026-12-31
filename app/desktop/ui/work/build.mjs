/** 工作窗口只加载这一个本地文档，不连接桌面陪伴服务。 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { getBuiltInSpriteSheet } from '@pierre/trees'
import { ASSETS, DESKTOP } from '../../../../core/contracts/spec.ts'
import { conversationEsbuildOptions, readConversationStyles } from '../conversation/build.mjs'
import { buildDefaultAgentAvatarCss } from '../appearance/build.mjs'
import { ownerAvatarPresetsDefine } from '../settings/companion-build.mjs'
import { renderActivityRail } from '../rail.ts'

const WORK_RAIL_TOOLS = `<div id="reminder" class="tool-icon rail-btn" hidden>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 5-2 5-2 8h16c0-3-2-3-2-8M10 20a2.5 2.5 0 0 0 4 0"/><path class="muted-bell" d="M3 3l18 18"/></svg>
          <select id="notice" aria-label="鱼鱼的工作提醒" data-i18n-aria="sidebar.reminder">
            <option value="off" data-i18n="notice.off">关闭</option>
            <option value="attention" data-i18n="notice.attention">仅待我处理</option>
            <option value="all" data-i18n="notice.all">待处理和结束</option>
          </select>
        </div>`

const WORK_RAIL_BOTTOM = `<button id="settings" class="tool-icon rail-btn" type="button" aria-label="设置" data-i18n-aria="sidebar.settings" title="设置" data-i18n-title="sidebar.settings" aria-haspopup="dialog" aria-controls="workSettings" hidden>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.6 2-.5 2.3-2.4 1.4-2.2-.8L2 9.1l1.8 1.6v2.6L2 14.9l2.5 4.2 2.2-.8 2.4 1.4.5 2.3h4.8l.5-2.3 2.4-1.4 2.2.8 2.5-4.2-1.8-1.6v-2.6L22 9.1l-2.5-4.2-2.2.8-2.4-1.4-.5-2.3Z"/><circle cx="12" cy="12" r="3.5"/></svg>
        </button>`

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
const hash = text => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'"

// Ship notices for the code actually bundled, including transitive dependencies.
function workNotices(inputs) {
  const packages = new Set()
  for (const input of Object.keys(inputs)) {
    const root = resolve(input).replaceAll('\\', '/').match(/^(.+\/node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]
    if (root) packages.add(root)
  }
  const sections = [read('T3-LICENSE.txt'), read('terminal/ghostty/LICENSE'), read('terminal/ghostty/fonts/LICENSE')]
  for (const root of [...packages].sort()) {
    const { name, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const files = readdirSync(root).filter(file => /^(?:licen[cs]e|notice)(?:\.(?:md|txt))?$/i.test(file))
    for (const file of files.sort()) sections.push(name + '@' + version + ' — ' + file + '\n\n' + readFileSync(join(root, file), 'utf8'))
  }
  return sections.join('\n\n')
}

export function buildWorkPage(outputFile, { bridge, style = '' } = {}) {
  const agentAvatarCss = buildDefaultAgentAvatarCss()
  const sharedConv = conversationEsbuildOptions({
    define: {
      __MINIMAP_PREVIEW_CHARS__: String(DESKTOP.work.minimapPreviewChars),
      __WORK_APP_ICONS__: String(DESKTOP.work.maxAppIcons),
      __THOUGHT_PREVIEW_CHARS__: String(DESKTOP.work.thoughtPreviewSourceChars),
      __IMAGE_SCHEME__: JSON.stringify(DESKTOP.work.imageScheme),
      __DETAILS__: JSON.stringify(DESKTOP.work.details),
      __USAGE_PERIODS__: JSON.stringify(DESKTOP.work.usage.periods),
      __USAGE_LIMITS_REFRESH_MS__: String(DESKTOP.work.usage.limitsRefreshMs),
      __WORK_COMPOSER__: JSON.stringify(DESKTOP.work.composer),
      __WORK_TITLE_CHARS__: String(DESKTOP.work.maxTitleChars),
      'globalThis.__WORK_MAX_REQUEST_BYTES__': String(DESKTOP.work.maxRequestBytes),
      'globalThis.__WORK_MAX_REQUEST_ID_CHARS__': String(DESKTOP.work.maxRequestIdChars),
      'globalThis.__SETTLED_RETENTION__': JSON.stringify({
        defaultDays: DESKTOP.work.settledRetention.defaultDays,
        disabledValue: DESKTOP.work.settledRetention.disabledValue,
        minDays: DESKTOP.work.settledRetention.minDays,
        maxDays: DESKTOP.work.settledRetention.maxDays,
      }),
      'globalThis.__AGENT_ROLES_LIMITS__': JSON.stringify({
        maxRoles: DESKTOP.work.crossAgents.maxRoles,
        minConcurrent: DESKTOP.work.crossAgents.minConcurrent,
        maxConcurrent: DESKTOP.work.crossAgents.maxConcurrent,
      }),
      __MEMORY_IDLE_MINUTES__: String(DESKTOP.work.memories.idleDelayMs / 60_000),
      __MEMORY_PAGE_SIZE__: String(DESKTOP.work.memories.listPageSize),
      __PROVIDER_ID_LENGTH__: String(DESKTOP.work.providerSettings.name),
      __PROVIDER_COLOR__: JSON.stringify(DESKTOP.work.providerSettings.accent),
      __PROVIDER_REFRESH_MS__: String(DESKTOP.work.providerSettings.refreshMs),
      __WORK_TERMINAL_SCROLLBACK__: String(DESKTOP.work.terminal.scrollbackBytes),
      __WORK_BROWSER_TABS__: String(DESKTOP.work.browserMaxTabs),
      __WORK_BROWSER_URL__: String(DESKTOP.work.browserMaxUrl),
      __VISUAL_LAYOUT__: JSON.stringify(DESKTOP.work.visualLayout),
      __VISUAL_PREVIEW__: JSON.stringify(DESKTOP.work.visualPreview),
      __VISUAL_SCHEME__: JSON.stringify(DESKTOP.work.visualScheme),
      ...ownerAvatarPresetsDefine(),
    },
  })
  const css = [read('../tokens.css'), read('../components.css'), agentAvatarCss,
    readConversationStyles({ includeDiagram: true }),
    read('work.css').replace('{{TOOLBAR_HEIGHT}}', String(DESKTOP.work.inspectorToolbarHeight)),
    read('details/details.css'), read('composer.css'), read('bloodlust.css'), read('activity.css'), read('background.css'), read('timeline-minimap.css'), read('branch-toolbar.css'), read('../settings/shell.css'), read('../settings/companion-panels.css'), read('settings.css'), read('provider-panel.css'), read('../mcp-panel.css'), read('../cua-panel.css'), read('usage.css'), read('sidebar.css'), read('new-thread.css'),
    read('inspector.css'), read('preview-content.css'), read('issues.css'), read('memory-settings.css'), read('storage-settings.css'), read('monitor.css'), read('agent-roles-settings.css'), read('spellbook.css'), read('spell-forge-inline.css'),
    ...['message', 'visual-frame'].map(name => read('markdown/' + name + '.css'))].join('\n')
  const bundle = buildSync({
    metafile: true,
    entryPoints: [fileURLToPath(new URL('./client.ts', import.meta.url))],
    ...sharedConv,
    bundle: true, write: false, minify: true, platform: 'browser', format: 'iife', target: 'safari16', charset: 'utf8', legalComments: 'inline',
  })
  const js = bundle.outputFiles[0].text
  const adapter = bridge?.outputFiles[0].text.replace(/<\/script/gi, '<\\/script') ?? ''
  if (/<\/style/i.test(style)) throw new Error('工作台样式包含无效的结束标签')
  const styles = [css, style].filter(Boolean), scripts = [adapter, js].filter(Boolean)
  writeFileSync(join(dirname(outputFile), DESKTOP.files.workNotices),
    workNotices({ ...bundle.metafile.inputs, ...bridge?.metafile.inputs }))
  const policy = [
    "default-src 'none'", "script-src 'wasm-unsafe-eval' " + scripts.map(hash).join(' '), 'style-src ' + styles.map(hash).join(' '),
    'img-src data: ' + DESKTOP.work.imageScheme + ': ' + DESKTOP.appearance.scheme + ':', 'media-src data:', "connect-src 'none'", "object-src 'none'", 'frame-src ' + DESKTOP.work.visualScheme + ':', "base-uri 'none'", "form-action 'none'",
  ].join('; ')
  const { avatar } = JSON.parse(read('../../../../' + ASSETS.file))
  if (!/^data:image\/(webp|png);base64,[a-zA-Z0-9+/=]+$/.test(avatar)) throw new Error('工作台头像资源无效')
  const icons = getBuiltInSpriteSheet('complete') + read('markdown/file-icons.svg')
  // Decode the ocean backdrop up front; keep the remaining layers inert in the template.
  const surfOcean = 'data:image/webp;base64,' + readFileSync(new URL('../welcome/art/' + DESKTOP.welcome.preview, import.meta.url)).toString('base64')
  const surfArt = ['stride', 'reach'].map(name => {
    const bytes = readFileSync(new URL('../welcome/art/' + name + '.webp', import.meta.url))
    return '<img alt="" data-layer="' + name + '" src="data:image/webp;base64,' + bytes.toString('base64') + '">'
  }).join('')
  const activityRail = renderActivityRail({
    mode: 'work',
    activeModule: 'work',
    workEnabled: true,
    avatarSrc: avatar,
    toolsHtml: WORK_RAIL_TOOLS,
    bottomHtml: WORK_RAIL_BOTTOM,
  })
  const body = read('body.html').replace('{{ACTIVITY_RAIL}}', () => activityRail)
    .replace('{{SURF_OCEAN}}', surfOcean)
    .replace('{{SURF_ART}}', surfArt)
    .replace('{{PAGE}}', String(DESKTOP.work.settledInitialCount)).replace('{{MORE}}', String(DESKTOP.work.settledPageCount))
    .replace(/{{(CODEX|GROK|DSH|CURSOR)}}/g, (_, id) => Buffer.from(read(id.toLowerCase() + '.svg')).toString('base64'))
    .replace('{{AGY}}', readFileSync(new URL('agy.png', import.meta.url)).toString('base64'))
    .replace('{{MAX}}', String(DESKTOP.work.maxDraftChars)).replace('{{FOLDER}}', read('folder.svg'))
  writeFileSync(outputFile, `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>工作台 · 大肥鱼</title>
<!-- ${read('T3-LICENSE.txt')} -->
<style>${styles.join('</style><style>')}</style></head>
<body class="cf-app-body" data-cf-controls="manual">${body}<div class="file-icon-sprite" aria-hidden="true">${icons}</div><script>${scripts.join('</script><script>')}</script></body></html>`)
}
