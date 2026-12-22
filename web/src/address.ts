// What the page's address says is selected. It is the only place selections are kept.
import { MIGRATIONS, type Scenario, type Variant } from './model.ts'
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
  const id = (key: string) => (q.has(key) ? Number(q.get(key)) : undefined)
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
