import assert from 'node:assert/strict'
import { test } from 'node:test'
import { depths } from './road.ts'
import { apply, chain, counts, emptyRun, explain, migrationOver, narrate, type Event, type Run } from './model.ts'

const settings = { variant: 'BOTH', seed: 1, rate: 400, pool: 2, reportSeconds: 3, lockTimeoutMs: 100, retries: 6, sampling: true } as const
const blocked = { migration: ['report'], r1: ['migration'], r2: ['migration'] }

/** Two connections: both stuck behind the migration, a third request queueing for either. */
const log: Event[] = [
  { type: 'RunStarted', t: 0, run: 1, settings, migrationAtMs: 1500, reportAtMs: 1000, reportSql: '', migrationSql: '' },
  { type: 'TrafficStarted', t: 0 },
  { type: 'JobStarted', t: 1_000_000, job: 'REPORT', attempt: 1 },
  { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
  { type: 'Due', t: 1_510_000, id: 1, write: false, row: 11, sent: 1_510_000 },
  { type: 'Started', t: 1_510_100, id: 1, lane: 0 },
  { type: 'Due', t: 1_520_000, id: 2, write: true, row: 22, sent: 1_520_000 },
  { type: 'Started', t: 1_520_100, id: 2, lane: 1 },
  { type: 'Due', t: 1_600_000, id: 3, write: false, row: 33, sent: 1_600_000 },
  { type: 'Sample', t: 2_000_000, took: 900, blocked },
  { type: 'Sample', t: 3_990_000, took: 900, blocked },
  { type: 'JobEnded', t: 4_000_000, job: 'REPORT', attempt: 1, outcome: 'COMPLETED', error: null },
  { type: 'JobEnded', t: 4_005_000, job: 'MIGRATION', attempt: 1, outcome: 'COMPLETED', error: null },
  { type: 'Finished', t: 4_006_000, id: 1, outcome: 'COMPLETED', error: null },
  { type: 'Started', t: 4_006_100, id: 3, lane: 0 },
  { type: 'Finished', t: 4_007_000, id: 2, outcome: 'COMPLETED', error: null },
  { type: 'Finished', t: 4_008_000, id: 3, outcome: 'COMPLETED', error: null },
  { type: 'RunEnded', t: 4_010_000, status: 'DONE', message: null },
]

function build(events: Event[]): Run {
  const run = emptyRun(1)
  events.forEach((e) => apply(run, e))
  return run
}

test('the chain runs from a request through the migration to the report', () => {
  assert.deepEqual(chain('r1', blocked), ['migration', 'report'])
  assert.deepEqual(chain('migration', blocked), ['report'])
  assert.deepEqual(chain('r1', { r1: ['r2'], r2: ['r1'] }), ['r2'])
})

test('a stuck request is explained through the whole chain', () => {
  const run = build(log)
  assert.equal(explain(run, run.requests[0], run.now),
    'Request 1, reading order 11, took 2.5 s. It was stuck in Postgres behind the migration, which was waiting for the report.')
})

test('a request that left late with connections free was not queueing', () => {
  const run = build([
    log[0], log[1],
    { type: 'Due', t: 100_000, id: 1, write: false, row: 1, sent: 115_000 },
    { type: 'Started', t: 116_000, id: 1, lane: 0 },
    { type: 'Finished', t: 117_000, id: 1, outcome: 'COMPLETED', error: null },
  ])
  assert.equal(counts(run, 110_000).waiting, 0)
  assert.equal(Math.max(...depths(run, run.now, 1000, 200_000)), 0)
  assert.equal(Math.max(...depths(build(log), 4_010_000, 1000, 4_200_000)), 1)
})

test('a migration cancelled between retries is reported as cancelled, not as given up', () => {
  const run = build([
    log[0], log[1],
    { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
    { type: 'JobEnded', t: 1_600_000, job: 'MIGRATION', attempt: 1, outcome: 'LOCK_TIMEOUT', error: 'lock timeout' },
  ])
  assert.equal(migrationOver(run), false)
  apply(run, { type: 'SteppedIn', t: 1_700_000, action: 'cancelled the migration' })
  assert.equal(migrationOver(run), true)
  apply(run, { type: 'RunEnded', t: 2_000_000, status: 'DONE', message: null })
  assert.match(narrate(run, run.now).detail!, /migration was cancelled/)
})

test('a later, shorter sample does not hide what was behind the migration', () => {
  const run = build(log.slice(0, 11))
  apply(run, { type: 'Sample', t: 4_002_000, took: 900, blocked: { r1: ['migration'] } })
  assert.deepEqual(run.requests[0].behind, ['migration', 'report'])
})

test('a queued request is traced through the pool to what held the connections', () => {
  const run = build(log)
  assert.equal(explain(run, run.requests[2], run.now),
    'Request 3, reading order 33, took 2.4 s. It waited 2.4 s for a free connection because 2 of the 2 connections were held by requests stuck behind the migration, which was waiting for the report.')
})

test('requests still waiting count as slow while the jam lasts', () => {
  const run = build(log.slice(0, 11))
  const c = counts(run, run.now)
  assert.deepEqual([c.sent, c.waiting, c.stuck, c.slow], [3, 1, 2, 3])
  assert.equal(narrate(run, run.now).tone, 'jam')
  assert.match(narrate(run, run.now).text, /lines up behind the migration/)
})

test('the verdict counts every ending and leads with the slow requests, not an average', () => {
  const run = build(log)
  const story = narrate(run, run.now)
  assert.equal(story.text, '3 of 3 requests took more than half a second. The slowest took 2.5 s.')
  const c = counts(run, run.now)
  assert.equal(c.completed + c.failed + c.cancelled, c.sent)
})
