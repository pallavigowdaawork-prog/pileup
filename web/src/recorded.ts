// The rules of the page of recorded runs: which runs may be recorded, which recording an address means, and
// the tour it opens with. Nothing here needs a browser.
import {
  counts,
  fold,
  MIGRATIONS,
  number,
  outcome,
  type Event,
  type Scenario,
  type Variant,
} from './model.ts'
import type { Kept } from './runs.ts'

/** True only in the build made with `--mode recorded`. Under plain Node there is no `import.meta.env`. */
export const RECORDED = import.meta.env?.MODE === 'recorded'

/** What the index says of one log. */
export function summary(events: Event[]): Kept {
  const run = fold(events)
  return {
    run: run.id,
    settings: run.settings!,
    status: run.status!,
    steppedIn: run.steppedIn.length > 0,
    slow: counts(run, Infinity).slow,
  }
}

/** Why a run is not fit to be shown as a recording, or undefined if it is. */
export function refusal(events: Event[]): string | undefined {
  const run = fold(events)
  if (run.status !== 'DONE') return `it ended ${run.status}: ${run.message}`
  if (run.steppedIn.length) return 'somebody stepped in'
  const unfinished = run.requests.filter((r) => r.outcome !== 'COMPLETED').length
  if (unfinished) return `${unfinished} requests did not complete`
  const { others } = outcome(run)
  if (others.length) return `${others.length} slow requests were not mainly the migration's doing`
  for (const job of ['report', 'migration'] as const) {
    // a lock_timeout on a try before the last one is how the safer way works
    const last = run[job].at(-1)
    if (last && last.outcome !== 'COMPLETED') return `the ${job} ended ${last.outcome}`
  }
  const outside = events.some(
    (e) => e.type === 'Sample' && Object.entries(e.blocked).flat(2).includes('outside'),
  )
  if (outside) return 'a session from outside this run was waiting or in the way'
  if (run.stalls.length) return 'the app or the database stopped answering'
  const lag = events.flatMap((e) => (e.type === 'Due' ? [e.sent - e.t] : [])).sort((a, b) => a - b)
  const p99 = lag[Math.min(lag.length - 1, Math.floor(lag.length * 0.99))]
  if (p99 >= 20_000) return `the app sent late: p99 of sent minus due was ${(p99 / 1000).toFixed(1)} ms`
}

/** What the page reads of its address to choose a recording. */
export interface Asked {
  scenario?: Scenario
  variant?: Variant
  shown?: number
  before?: number
  t?: number
  chosen?: object
}

/** The recording an address means: the run it names if there is one, or else the one for its choices. */
export function choose(index: Kept[], asked: Asked) {
  const named = index.find((k) => k.run === asked.shown)
  const scenario = named?.settings.scenario ?? asked.scenario ?? 'ADD_COLUMN'
  let variant = named?.settings.variant ?? asked.variant ?? 'BOTH'
  if (variant === 'BOTH_SAFER' && !MIGRATIONS[scenario].safer) variant = 'BOTH'
  const of = (v: Variant) =>
    index.find((k) => k.settings.scenario === scenario && k.settings.variant === v)?.run
  const run = named?.run ?? of(variant)
  // the safer way is shown beside the plain run, unless the address names another to compare with
  const before =
    index.find((k) => k.run === asked.before && k.run !== run)?.run ??
    (variant === 'BOTH_SAFER' ? of('BOTH') : undefined)
  return { scenario, variant, run, before }
}

/** The tour a bare address opens with: the report alone, the migration alone, then both. */
export const TOUR: Variant[] = ['REPORT_ONLY', 'MIGRATION_ONLY', 'BOTH']
/** How long each of the first two plays, in microseconds. */
export const GLANCE = 3_000_000

/** An address that selects anything skips the tour, and so does a wish for less motion. */
export function tourStart(asked: Asked, still: boolean): number | undefined {
  const { scenario, variant, shown, before, t, chosen } = asked
  const selects = [scenario, variant, shown, before, t, chosen].some((value) => value !== undefined)
  return still || selects ? undefined : 0
}

/** The step after this moment of this step's playback; undefined once the tour is over. */
export function tourNext(step: number, at: number, playing: boolean): number | undefined {
  if (step < TOUR.length - 1) return at >= GLANCE ? step + 1 : step
  return playing ? step : undefined
}

export function tourLine(step: number, slow: number, sent: number): string {
  const what = ['A slow report reading the table, by itself', 'The migration by itself', 'Both at once'][step]
  const result = slow
    ? `${number(slow)} of ${number(sent)} requests wait more than half a second`
    : `none of ${number(sent)} requests waits half a second`
  return `${step + 1} of ${TOUR.length}. ${what}: ${result}.`
}
