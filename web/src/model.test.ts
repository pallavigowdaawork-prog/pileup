import assert from 'node:assert/strict'
import { test } from 'node:test'
import { depths, layout, pick, worst } from './road.ts'
import { apply, BEHIND, blockedUntil, cause, chain, compare, counts, emptyRun, explain, fold, migrationOver, narrate, replay, type Event, type Run } from './model.ts'

const settings = { scenario: 'ADD_COLUMN', variant: 'BOTH', seed: 1, rate: 400, pool: 2, reportSeconds: 3, lockTimeoutMs: 100, retries: 6, sampling: true } as const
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
  assert.doesNotMatch(narrate(run, run.now).text, /gave up/)
})

test('a later, shorter sample does not hide what was behind the migration', () => {
  const run = build(log.slice(0, 11))
  apply(run, { type: 'Sample', t: 4_002_000, took: 900, blocked: { r1: ['migration'] } })
  assert.deepEqual(run.requests[0].behind, ['migration', 'report'])
})

test('a queued request is traced through the pool to what held the connections', () => {
  const run = build(log)
  assert.equal(explain(run, run.requests[2], run.now),
    'Request 3, reading order 33, took 2.4 s. Nearly all of that was waiting for a free connection, because all 2 connections were held by requests stuck behind the migration, which was waiting for the report.')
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
  assert.equal(story.text, 'A migration that ran for under 15 ms made 3 of 3 requests take more than half a second.')
  assert.match(story.detail!, /slowest took 2.5 s.*waited 2.5 s for the table/)
  const c = counts(run, run.now)
  assert.equal(c.completed + c.failed + c.cancelled, c.sent)
})

/** A first try that gives up, and a second that gets the table, with requests either side of each. */
const retried: Event[] = [
  { ...log[0], settings: { ...settings, variant: 'BOTH_SAFER' } } as Event, log[1],
  { type: 'JobStarted', t: 1_000_000, job: 'REPORT', attempt: 1 },
  { type: 'Due', t: 1_200_000, id: 1, write: false, row: 1, sent: 1_200_000 },
  { type: 'Started', t: 1_200_100, id: 1, lane: 0 },
  { type: 'Finished', t: 1_201_000, id: 1, outcome: 'COMPLETED', error: null },
  { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
  { type: 'Due', t: 1_510_000, id: 2, write: false, row: 2, sent: 1_510_000 },
  { type: 'Started', t: 1_510_100, id: 2, lane: 1 },
  { type: 'Sample', t: 1_540_000, took: 900, blocked: { migration: ['report'], r2: ['migration'] } },
  { type: 'JobEnded', t: 1_600_000, job: 'MIGRATION', attempt: 1, outcome: 'LOCK_TIMEOUT', error: 'lock timeout' },
  { type: 'Finished', t: 1_601_000, id: 2, outcome: 'COMPLETED', error: null },
  { type: 'JobStarted', t: 2_700_000, job: 'MIGRATION', attempt: 2 },
  { type: 'Sample', t: 2_740_000, took: 900, blocked: { migration: ['report'] } },
  { type: 'JobEnded', t: 2_780_000, job: 'REPORT', attempt: 1, outcome: 'COMPLETED', error: null },
  { type: 'JobEnded', t: 2_785_000, job: 'MIGRATION', attempt: 2, outcome: 'COMPLETED', error: null },
  { type: 'Due', t: 3_000_000, id: 3, write: true, row: 3, sent: 3_000_000 },
  { type: 'Started', t: 3_000_100, id: 3, lane: 0 },
  { type: 'Finished', t: 3_001_000, id: 3, outcome: 'COMPLETED', error: null },
  { type: 'RunEnded', t: 3_010_000, status: 'DONE', message: null },
]

const picture = (run: Run, now: number) => {
  const { slowest, ...rest } = counts(run, now)
  return { ...rest, slowest: slowest?.id, story: narrate(run, now) }
}

test('playback of a log gives the same picture as the live run did at that moment', () => {
  for (const events of [log, retried]) {
    // live, the events arrive in batches 50 ms apart, and the screen is drawn a margin behind the newest
    const live = emptyRun()
    const playback = replay(events)
    let next = 0
    for (let wall = 0; next < events.length; wall += 50_000) {
      while (next < events.length && events[next].t <= wall) apply(live, events[next++])
      for (let since = 0; since < 50_000; since += 10_000) {
        const shown = Math.min(live.now, live.now - BEHIND + since)
        if (live.phase !== 'running' || shown < 0) continue
        assert.deepEqual(picture(live, shown), picture(playback(shown), shown), `at ${shown}`)
      }
    }
  }
})

test('the longest queue there has been is never below the number waiting now', () => {
  const run = fold(log)
  for (let t = 0; t <= run.now; t += 7_000) assert.ok(worst(run, t) >= counts(run, t).waiting, `at ${t}`)
  assert.equal(worst(run, run.now), 1)
})

test('a moment in the past shows nothing that had not happened yet', () => {
  const run = replay(log)(1_515_000)
  assert.deepEqual([counts(run, 1_515_000).sent, counts(run, 1_515_000).stuck, counts(run, 1_515_000).slow], [1, 0, 0])
})

test('only what the migration held up is laid at its door', () => {
  const run = fold(log)
  assert.deepEqual(run.requests.map((r) => cause(run, r, run.now)), ['lock', 'lock', 'pool'])
  // a request that was slow on its connection with no lock in sight
  const quiet = fold([
    log[0], log[1],
    { type: 'Due', t: 100_000, id: 1, write: true, row: 5, sent: 100_000 },
    { type: 'Started', t: 100_100, id: 1, lane: 0 },
    { type: 'Finished', t: 312_100, id: 1, outcome: 'COMPLETED', error: null },
  ])
  assert.equal(cause(quiet, quiet.requests[0], quiet.now), undefined)
  assert.match(explain(quiet, quiet.requests[0], quiet.now), /212 ms on its connection and was never seen waiting for a lock, so no lock explains/)
})

test('a migration that gave up says so in the headline', () => {
  const run = fold([
    { ...log[0], settings: { ...settings, variant: 'BOTH_SAFER', retries: 0 } } as Event, log[1],
    { type: 'Due', t: 100_000, id: 1, write: false, row: 5, sent: 100_000 },
    { type: 'Started', t: 100_100, id: 1, lane: 0 },
    { type: 'Finished', t: 101_000, id: 1, outcome: 'COMPLETED', error: null },
    { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
    { type: 'JobEnded', t: 1_600_000, job: 'MIGRATION', attempt: 1, outcome: 'LOCK_TIMEOUT', error: 'lock timeout' },
    { type: 'RunEnded', t: 2_000_000, status: 'DONE', message: null },
  ])
  assert.match(narrate(run, run.now).text, /^The migration gave up after 1 try, so the change was not made\./)
  // a migration that never finished has no duration to set beside another
  assert.doesNotMatch(compare(run, run).detail!, /start to finish/)
})

test('two runs are compared only if they were sent the same traffic and nobody stepped in', () => {
  const before = fold(log)
  assert.match(compare(before, fold(log)).text, /3 of 3 requests took more than half a second/)
  const other = fold(log.map((e) => (e.type === 'Due' && e.id === 2 ? { ...e, row: 99 } : e)))
  assert.match(compare(before, other).text, /not sent the same traffic/)
  const touched = fold([...log.slice(0, -1), { type: 'SteppedIn', t: 4_009_000, action: 'cancelled the report' }, log.at(-1)!])
  assert.match(compare(before, touched).text, /you stepped in/)
})

// The risky parts of the drawing: which request a pointer picks, and where a wait starts and ends.

test('a wait is drawn to the end only if it was still seen within a sample of the end', () => {
  const span = { start: 0, end: 1_000_000, blockedFrom: 100_000 }
  assert.equal(blockedUntil({ ...span, blockedTo: 920_000 }, 2_000_000), 1_000_000)
  assert.equal(blockedUntil({ ...span, blockedTo: 919_999 }, 2_000_000), 919_999)
  // still going: it runs to the moment drawn while the samples keep seeing it, and stops where they stopped
  assert.equal(blockedUntil({ blockedFrom: 100_000, blockedTo: 450_000 }, 500_000), 500_000)
  assert.equal(blockedUntil({ blockedFrom: 100_000, blockedTo: 200_000 }, 500_000), 200_000)
})

test('a wait starts at the first sample that saw it', () => {
  const run = fold(log)
  assert.equal(run.requests[0].blockedFrom, 2_000_000)
  assert.equal(run.requests[0].blockedTo, 3_990_000)
  assert.equal(run.requests[2].blockedFrom, undefined)
})

test('the pointer picks the request under it, on its lane, the slip road or the migration', () => {
  const run = fold(log)
  const l = layout(1000, run)
  const x = (t: number) => (t / l.end) * l.width
  const lane = (n: number) => l.roadY + n * l.lane + l.lane / 2
  assert.deepEqual(pick(l, run, run.now, x(3_000_000), lane(0)), { kind: 'request', id: 1 })
  assert.deepEqual(pick(l, run, run.now, x(3_000_000), lane(1)), { kind: 'request', id: 2 })
  // request 3 took over lane 0: here both are within reach, and the one that took longer wins
  assert.deepEqual(pick(l, run, run.now, x(4_008_000) + 3, lane(0)), { kind: 'request', id: 1 })
  assert.deepEqual(pick(l, run, run.now, x(3_000_000), l.slipY + 10), { kind: 'request', id: 3 })
  assert.deepEqual(pick(l, run, run.now, 5, l.migrationY + 5), { kind: 'migration' })
  assert.equal(pick(l, run, run.now, x(500_000), lane(0)), undefined)
  // at an earlier moment, what had not started cannot be picked
  assert.equal(pick(l, fold(log), 1_505_000, x(3_000_000), lane(0)), undefined)
})

test('a concurrent build is not said to hold the road up', () => {
  const quiet: Event[] = [
    { ...log[0], settings: { ...settings, scenario: 'INDEX', variant: 'BOTH_SAFER' } } as Event, log[1], log[2], log[3],
    { type: 'Sample', t: 1_600_000, took: 900, blocked: { migration: ['report'] } },
  ]
  assert.match(narrate(fold(quiet), 1_600_000).text, /without locking anyone out/)
})
