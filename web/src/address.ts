// What the page's address says is selected. It is the only place selections are kept.
import { MIGRATIONS, type Scenario, type Story, type Variant } from './model.ts'
import type { Pick } from './road.ts'

export const url = () => new URLSearchParams(location.search)
export type Changes = Record<string, string | number | undefined>

/** Back undoes a choice of scenario or the start of tracing, not every arrow key or keystroke after it. */
export function remember(changes: Changes, replace = false) {
  const next = url()
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) next.delete(key)
    else next.set(key, String(value))
  }
  history[replace ? 'replaceState' : 'pushState'](null, '', `?${next}`)
}

export function readUrl() {
  const q = url()
  // an address is not trusted: what is not a number counts as unset
  const id = (key: string) => (Number.isFinite(Number(q.get(key) ?? NaN)) ? Number(q.get(key)) : undefined)
  const chosen: Pick | undefined =
    q.get('trace') === 'migration'
      ? { kind: 'migration' }
      : q.has('trace')
        ? { kind: 'request', id: Number(q.get('trace')) }
        : undefined
  // unset means "whatever is on screen"; an address is not trusted, so an unknown name counts as unset
  const known = <T extends string>(key: string, names: string[]) =>
    names.includes(q.get(key)!) ? (q.get(key) as T) : undefined
  const scenario = known<Scenario>('migration', Object.keys(MIGRATIONS))
  const variant = known<Variant>('send', ['REPORT_ONLY', 'MIGRATION_ONLY', 'BOTH', 'BOTH_SAFER'])
  return {
    scenario,
    variant,
    chosen,
    on: id('on'),
    shown: id('run'),
    before: id('compare'),
    t: id('t'),
    reportSeconds: id('report'),
    lockTimeoutMs: id('lock_timeout') ?? 100,
    retries: id('retries') ?? 6,
  }
}

/** The sign for an address that asks for a run the server no longer has, when there is no other to show. */
export function nothingToShow(
  shown: number | undefined,
  fetched: unknown,
  earlier: unknown,
  latest: number,
): Story | undefined {
  // side by side, while the second run is going, the address holds only the first one
  const gone = fetched === 'gone' || (shown === undefined && earlier === 'gone')
  if (gone && !latest)
    return { tone: 'calm', text: 'That run is no longer kept.', detail: 'Start a run to see one.' }
}
