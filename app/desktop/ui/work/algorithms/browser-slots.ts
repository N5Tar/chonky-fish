// A slot owns one native view. A page handle identifies one assignment only.
export interface BrowserSlotTab {
  key: string
  pageId?: string
  worker?: boolean
  retired?: boolean
  lastRead?: number
  pinned?: boolean
  human?: boolean
  loading?: boolean
  url?: string
  title?: string
  error?: string
  mountError?: string
}

export interface ArchivedBrowserPage {
  readonly url?: string
  readonly title?: string
}

export interface BrowserSlotStats {
  created: number
  reused: number
  matched: number
  restored: number
  peak: number
}

export interface WorkSlots<TTab extends BrowserSlotTab = BrowserSlotTab> {
  assign(tab: TTab, worker: boolean, id?: string): void
  retire(tab: TTab): void
  acquire(tabs: Iterable<TTab>, active: object | null | undefined | false, url: string, restoreId?: string): TTab | undefined
  readonly stats: BrowserSlotStats
  readonly archive: Map<string, ArchivedBrowserPage>
}

export const pageId = (tab?: { readonly key?: string; readonly pageId?: string } | null): string | undefined =>
  tab?.pageId || tab?.key

export function workSlots<TTab extends BrowserSlotTab = BrowserSlotTab>(): WorkSlots<TTab> {
  const archive = new Map<string, ArchivedBrowserPage>()
  const stats: BrowserSlotStats = { created: 0, reused: 0, matched: 0, restored: 0, peak: 0 }
  let clock = 0
  function assign(tab: TTab, worker: boolean, id?: string): void {
    tab.worker = worker
    tab.pageId = id || tab.key
    stats.created++
  }
  function retire(tab: TTab): void {
    tab.lastRead = ++clock
    tab.retired = true
  }
  function acquire(
    tabs: Iterable<TTab>,
    active: object | null | undefined | false,
    url: string,
    restoreId?: string,
  ): TTab | undefined {
    let oldest: TTab | undefined
    for (const tab of tabs) {
      if (!tab.worker || !tab.retired || tab === active || tab.pinned || tab.human || tab.loading) continue
      if (tab.url === url && !tab.error && !tab.mountError && !restoreId) {
        stats.matched++
        tab.retired = false
        return tab
      }
      if (!oldest || (tab.lastRead !== undefined && oldest.lastRead !== undefined && tab.lastRead < oldest.lastRead)) {
        oldest = tab
      }
    }
    if (!oldest) return undefined
    archive.set(oldest.pageId || oldest.key, { url: oldest.url, title: oldest.title })
    oldest.pageId = restoreId || crypto.randomUUID()
    oldest.retired = false
    stats.reused++
    return oldest
  }
  return { assign, retire, acquire, stats, archive }
}
