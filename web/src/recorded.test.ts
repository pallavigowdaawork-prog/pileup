import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { MIGRATIONS, type Event, type Outcome, type Scenario, type Variant } from './model.ts'
import { choose, refusal, summary, tourLine, tourNext, tourStart } from './recorded.ts'
import type { Kept } from './runs.ts'

const variants: Variant[] = ['REPORT_ONLY', 'MIGRATION_ONLY', 'BOTH', 'BOTH_SAFER']
const settings = {
  scenario: 'ADD_COLUMN' as Scenario,
  variant: 'BOTH' as Variant,
  seed: 1,
  rate: 400,
  pool: 2,
  reportSeconds: 3,
  lockTimeoutMs: 100,
  retries: 6,
  sampling: true,
}
const index: Kept[] = (['ADD_COLUMN', 'COLUMN_TYPE'] as Scenario[])
  .flatMap((scenario) =>
    variants
      .filter((v) => v !== 'BOTH_SAFER' || MIGRATIONS[scenario].safer)
      .map((variant) => ({ ...settings, scenario, variant })),
  )
  .map((s, i) => ({ run: i + 1, settings: s, status: 'DONE', steppedIn: false, slow: 0 }))

test('an address means the run it names, or else the one for its choices', () => {
  assert.deepEqual(choose(index, {}), { scenario: 'ADD_COLUMN', variant: 'BOTH', run: 3, before: undefined })
  // the safer way has the plain run beside it
  assert.deepEqual(choose(index, { variant: 'BOTH_SAFER' }), {
    scenario: 'ADD_COLUMN',
    variant: 'BOTH_SAFER',
    run: 4,
    before: 3,
  })
  // a migration without a safer way has plain "both" instead
  assert.equal(choose(index, { scenario: 'COLUMN_TYPE', variant: 'BOTH_SAFER' }).run, 7)
  assert.equal(choose(index, { shown: 5, variant: 'BOTH' }).run, 5)
  assert.equal(choose(index, { shown: 5 }).scenario, 'COLUMN_TYPE')
  assert.equal(choose(index, { shown: 2, before: 1 }).before, 1)
  // a run that has been recorded again since the address was copied is simply not there
  assert.deepEqual(choose(index, { shown: 99, before: 98, variant: 'REPORT_ONLY' }), {
    scenario: 'ADD_COLUMN',
    variant: 'REPORT_ONLY',
    run: 1,
    before: undefined,
  })
})

test('a bare address opens the tour: report, migration, both', () => {
  assert.equal(tourStart({}, false), 0)
  assert.equal(tourStart({}, true), undefined)
  for (const asked of [{ variant: 'BOTH' as const }, { t: 0 }, { shown: 1 }, { chosen: {} }])
    assert.equal(tourStart(asked, false), undefined)
  assert.equal(tourNext(0, 2_900_000, true), 0)
  assert.equal(tourNext(0, 3_000_000, true), 1)
  assert.equal(tourNext(1, 3_100_000, true), 2)
  // the last one plays to its end
  assert.equal(tourNext(2, 7_900_000, true), 2)
  assert.equal(tourNext(2, 8_000_000, false), undefined)
  assert.equal(
    tourLine(0, 0, 3261),
    '1 of 3. A slow report reading the table, by itself: none of 3,261 requests waits half a second.',
  )
  assert.equal(
    tourLine(2, 1684, 3261),
    '3 of 3. Both at once: 1,684 of 3,261 requests wait more than half a second.',
  )
})

/** A run of one request and, unless asked otherwise, nothing wrong with it. */
function log({ lag = 0, took = 5_000, outcome = 'COMPLETED', status = 'DONE', steppedIn = false } = {}) {
  const events: Event[] = [
    {
      type: 'RunStarted',
      t: 0,
      run: 7,
      settings,
      migrationAtMs: 1500,
      reportAtMs: 1000,
      reportSql: '',
      migrationSql: '',
    },
    { type: 'TrafficStarted', t: 0 },
    { type: 'Due', t: 0, id: 1, write: false, row: 1, sent: lag },
    { type: 'Started', t: lag, id: 1, lane: 0 },
    { type: 'Finished', t: took, id: 1, outcome: outcome as 'COMPLETED', error: null },
    { type: 'RunEnded', t: took, status: status as 'DONE', message: null },
  ]
  if (steppedIn) events.splice(2, 0, { type: 'SteppedIn', t: 0, action: 'cancelled the report' })
  return events
}

test('only a clean run may be recorded', () => {
  assert.equal(refusal(log()), undefined)
  assert.match(refusal(log({ status: 'STOPPED' }))!, /ended STOPPED/)
  assert.match(refusal(log({ steppedIn: true }))!, /stepped in/)
  assert.match(refusal(log({ outcome: 'FAILED' }))!, /did not complete/)
  // slow, with no migration seen holding it
  assert.match(refusal(log({ took: 600_000 }))!, /not mainly the migration/)
  assert.equal(refusal(log({ lag: 19_000, took: 30_000 })), undefined)
  assert.match(refusal(log({ lag: 20_000, took: 30_000 }))!, /sent late/)
  assert.deepEqual(summary(log()), { run: 7, settings, status: 'DONE', steppedIn: false, slow: 0 })
})

test('every pair of migration and variant has its recording', () => {
  const kept: Kept[] = JSON.parse(readFileSync(new URL('../recordings/index.json', import.meta.url), 'utf8'))
  const pairs = (Object.keys(MIGRATIONS) as Scenario[]).flatMap((s) =>
    variants.filter((v) => v !== 'BOTH_SAFER' || MIGRATIONS[s].safer).map((v) => `${s}:${v}`),
  )
  assert.deepEqual(kept.map((k) => `${k.settings.scenario}:${k.settings.variant}`).sort(), pairs.sort())
  for (const k of kept) {
    const log = JSON.parse(readFileSync(new URL(`../recordings/${k.run}.json`, import.meta.url), 'utf8'))
    assert.deepEqual(summary(log), k)
    assert.equal(refusal(log), undefined)
  }
})

test('a run that was interfered with from outside the page is not recorded either', () => {
  const sample = (t: number, blocked: Record<string, string[]> = {}): Event => ({
    type: 'Sample',
    t,
    took: 900,
    blocked,
  })
  const with_ = (...events: Event[]) => {
    const all = log({ took: 30_000 })
    all.splice(-1, 0, ...events)
    return refusal(all)
  }
  const job = (kind: 'REPORT' | 'MIGRATION', outcome: Outcome, attempt = 1): Event[] => [
    { type: 'JobStarted', t: 1_000, job: kind, attempt },
    { type: 'JobEnded', t: 2_000, job: kind, attempt, outcome, error: null },
  ]
  assert.equal(with_(sample(40_000), ...job('REPORT', 'COMPLETED')), undefined)
  assert.match(with_(...job('MIGRATION', 'FAILED'))!, /migration ended FAILED/)
  assert.match(with_(...job('MIGRATION', 'LOCK_TIMEOUT'))!, /migration ended LOCK_TIMEOUT/)
  // giving up on a try that was not the last is what the safer way does
  assert.equal(with_(...job('MIGRATION', 'LOCK_TIMEOUT'), ...job('MIGRATION', 'COMPLETED', 2)), undefined)
  assert.match(with_(...job('REPORT', 'CANCELLED'))!, /report ended CANCELLED/)
  assert.match(with_(sample(40_000, { migration: ['report', 'outside'] }))!, /outside/)
  assert.match(with_(sample(40_000, { outside: ['migration'] }))!, /outside/)
  // a silence with nothing slow anywhere near it
  assert.match(with_(sample(40_000), sample(400_000))!, /stopped answering/)
})
