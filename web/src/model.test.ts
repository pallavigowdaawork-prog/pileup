import assert from 'node:assert/strict'
import { test } from 'node:test'
import { depths, layout, pick, worst } from './road.ts'
import { closures, explainMigration, settingsNote } from './model.ts'
import {
  apply,
  BEHIND,
  blockedUntil,
  cause,
  chain,
  compare,
  counts,
  emptyRun,
  explain,
  fold,
  migrationOver,
  narrate,
  replay,
  type Event,
  type Run,
} from './model.ts'

const settings = {
  scenario: 'ADD_COLUMN',
  variant: 'BOTH',
  seed: 1,
  rate: 400,
  pool: 2,
  reportSeconds: 3,
  lockTimeoutMs: 100,
  retries: 6,
  sampling: true,
} as const
const blocked = { migration: ['report'], r1: ['migration'], r2: ['migration'] }

/** Two connections: both stuck behind the migration, a third request queueing for either. */
/** A lock sample every 40 ms, as the sampler takes them, from one moment to another. */
const samples = (from: number, to: number, seen: Record<string, string[]> = {}): Event[] =>
  Array.from({ length: Math.floor((to - from) / 40_000) + 1 }, (_, i) => ({
    type: 'Sample',
    t: from + i * 40_000,
    took: 900,
    blocked: seen,
  }))
/** Puts samples and other events in the order they happened. */
const inOrder = (...events: Event[]) => events.sort((a, b) => a.t - b.t)

const log: Event[] = inOrder(
  {
    type: 'RunStarted',
    t: 0,
    run: 1,
    settings,
    migrationAtMs: 1500,
    reportAtMs: 1000,
    reportSql: '',
    migrationSql: '',
  },
  { type: 'TrafficStarted', t: 0 },
  { type: 'JobStarted', t: 1_000_000, job: 'REPORT', attempt: 1 },
  { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
  { type: 'Due', t: 1_510_000, id: 1, write: false, row: 11, sent: 1_510_000 },
  { type: 'Started', t: 1_510_100, id: 1, lane: 0 },
  { type: 'Due', t: 1_520_000, id: 2, write: true, row: 22, sent: 1_520_000 },
  { type: 'Started', t: 1_520_100, id: 2, lane: 1 },
  { type: 'Due', t: 1_600_000, id: 3, write: false, row: 33, sent: 1_600_000 },
  ...samples(40_000, 1_480_000),
  ...samples(1_520_000, 1_560_000, { migration: ['report'], r1: ['migration'], r2: ['migration'] }),
  ...samples(1_600_000, 3_960_000, blocked),
  { type: 'Sample', t: 3_990_000, took: 900, blocked },
  { type: 'JobEnded', t: 4_000_000, job: 'REPORT', attempt: 1, outcome: 'COMPLETED', error: null },
  { type: 'JobEnded', t: 4_005_000, job: 'MIGRATION', attempt: 1, outcome: 'COMPLETED', error: null },
  { type: 'Finished', t: 4_006_000, id: 1, outcome: 'COMPLETED', error: null },
  { type: 'Started', t: 4_006_100, id: 3, lane: 0 },
  { type: 'Finished', t: 4_007_000, id: 2, outcome: 'COMPLETED', error: null },
  { type: 'Finished', t: 4_008_000, id: 3, outcome: 'COMPLETED', error: null },
  { type: 'RunEnded', t: 4_010_000, status: 'DONE', message: null },
)

function build(events: Event[]): Run {
  const run = emptyRun(1)
  events.forEach((e) => apply(run, e))
  return run
}

/** The log as it stands with the jam at its height, before anything ends. */
const jammed = log.slice(
  0,
  log.findIndex((e) => e.type === 'JobEnded'),
)

test('the chain runs from a request through the migration to the report', () => {
  assert.deepEqual(chain('r1', blocked), ['migration', 'report'])
  assert.deepEqual(chain('migration', blocked), ['report'])
  assert.deepEqual(chain('r1', { r1: ['r2'], r2: ['r1'] }), ['r2'])
})

test('a stuck request is explained through the whole chain', () => {
  const run = build(log)
  assert.equal(
    explain(run, run.requests[0], run.now),
    'Request 1, reading order 11, took 2.5 s. It was stuck in Postgres behind the migration, which was waiting for the report.',
  )
})

test('a request that left late with connections free was not queueing', () => {
  const run = build([
    log[0],
    log[1],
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
    log[0],
    log[1],
    { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
    {
      type: 'JobEnded',
      t: 1_600_000,
      job: 'MIGRATION',
      attempt: 1,
      outcome: 'LOCK_TIMEOUT',
      error: 'lock timeout',
    },
  ])
  assert.equal(migrationOver(run), false)
  apply(run, { type: 'SteppedIn', t: 1_700_000, action: 'cancelled the migration' })
  assert.equal(migrationOver(run), true)
  apply(run, { type: 'RunEnded', t: 2_000_000, status: 'DONE', message: null })
  assert.match(narrate(run, run.now).detail!, /migration was cancelled/)
  assert.doesNotMatch(narrate(run, run.now).text, /gave up/)
})

test('a later, shorter sample does not hide what was behind the migration', () => {
  const run = build(jammed)
  apply(run, { type: 'Sample', t: 4_002_000, took: 900, blocked: { r1: ['migration'] } })
  assert.match(
    explain(run, run.requests[0], run.now),
    /behind the migration, which (is|was) waiting for the report/,
  )
})

test('a queued request is traced through the pool to what held the connections', () => {
  const run = build(log)
  assert.equal(
    explain(run, run.requests[2], run.now),
    'Request 3, reading order 33, took 2.4 s. Nearly all of that was waiting for a free connection, because all 2 connections were held by requests stuck behind the migration, which was waiting for the report.',
  )
})

test('requests still waiting count as slow while the jam lasts', () => {
  const run = build(jammed)
  const c = counts(run, run.now)
  assert.deepEqual([c.sent, c.waiting, c.stuck, c.slow], [3, 1, 2, 3])
  assert.equal(narrate(run, run.now).tone, 'jam')
  assert.match(narrate(run, run.now).text, /lines up behind the migration/)
})

test('the verdict counts every ending and leads with the slow requests, not an average', () => {
  const run = build(log)
  const story = narrate(run, run.now)
  assert.equal(
    story.text,
    'A migration that ran for under 15 ms made 3 of 3 requests take more than half a second.',
  )
  assert.match(story.detail!, /slowest took 2.5 s.*waited 2.5 s for the table/)
  const c = counts(run, run.now)
  assert.equal(c.completed + c.failed + c.cancelled, c.sent)
})

/** A first try that gives up, and a second that gets the table, with requests either side of each. */
const retried: Event[] = inOrder(
  { ...log[0], settings: { ...settings, variant: 'BOTH_SAFER' } } as Event,
  log[1],
  { type: 'JobStarted', t: 1_000_000, job: 'REPORT', attempt: 1 },
  { type: 'Due', t: 1_200_000, id: 1, write: false, row: 1, sent: 1_200_000 },
  { type: 'Started', t: 1_200_100, id: 1, lane: 0 },
  { type: 'Finished', t: 1_201_000, id: 1, outcome: 'COMPLETED', error: null },
  { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
  { type: 'Due', t: 1_510_000, id: 2, write: false, row: 2, sent: 1_510_000 },
  { type: 'Started', t: 1_510_100, id: 2, lane: 1 },
  { type: 'Sample', t: 1_540_000, took: 900, blocked: { migration: ['report'], r2: ['migration'] } },
  {
    type: 'JobEnded',
    t: 1_600_000,
    job: 'MIGRATION',
    attempt: 1,
    outcome: 'LOCK_TIMEOUT',
    error: 'lock timeout',
  },
  { type: 'Finished', t: 1_601_000, id: 2, outcome: 'COMPLETED', error: null },
  { type: 'JobStarted', t: 2_700_000, job: 'MIGRATION', attempt: 2 },
  { type: 'Sample', t: 2_740_000, took: 900, blocked: { migration: ['report'] } },
  { type: 'JobEnded', t: 2_780_000, job: 'REPORT', attempt: 1, outcome: 'COMPLETED', error: null },
  { type: 'JobEnded', t: 2_785_000, job: 'MIGRATION', attempt: 2, outcome: 'COMPLETED', error: null },
  { type: 'Due', t: 3_000_000, id: 3, write: true, row: 3, sent: 3_000_000 },
  { type: 'Started', t: 3_000_100, id: 3, lane: 0 },
  { type: 'Finished', t: 3_001_000, id: 3, outcome: 'COMPLETED', error: null },
  { type: 'RunEnded', t: 3_010_000, status: 'DONE', message: null },
  ...samples(40_000, 1_500_000),
  ...samples(1_580_000, 2_700_000),
  ...samples(2_780_000, 3_000_000),
)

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
  assert.deepEqual(
    [counts(run, 1_515_000).sent, counts(run, 1_515_000).stuck, counts(run, 1_515_000).slow],
    [1, 0, 0],
  )
})

test('only what the migration held up is laid at its door', () => {
  const run = fold(log)
  assert.deepEqual(
    run.requests.map((r) => cause(run, r, run.now)),
    ['lock', 'lock', 'pool'],
  )
  // a request that was slow on its connection with no lock in sight
  const quiet = fold([
    log[0],
    log[1],
    { type: 'Due', t: 100_000, id: 1, write: true, row: 5, sent: 100_000 },
    { type: 'Started', t: 100_100, id: 1, lane: 0 },
    { type: 'Finished', t: 312_100, id: 1, outcome: 'COMPLETED', error: null },
  ])
  assert.equal(cause(quiet, quiet.requests[0], quiet.now), undefined)
  assert.match(
    explain(quiet, quiet.requests[0], quiet.now),
    /212 ms on its connection and was never seen waiting for a lock, so no lock explains/,
  )
})

test('a migration that gave up says so in the headline', () => {
  const run = fold([
    { ...log[0], settings: { ...settings, variant: 'BOTH_SAFER', retries: 0 } } as Event,
    log[1],
    { type: 'Due', t: 100_000, id: 1, write: false, row: 5, sent: 100_000 },
    { type: 'Started', t: 100_100, id: 1, lane: 0 },
    { type: 'Finished', t: 101_000, id: 1, outcome: 'COMPLETED', error: null },
    { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
    {
      type: 'JobEnded',
      t: 1_600_000,
      job: 'MIGRATION',
      attempt: 1,
      outcome: 'LOCK_TIMEOUT',
      error: 'lock timeout',
    },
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
  const touched = fold([
    ...log.slice(0, -1),
    { type: 'SteppedIn', t: 4_009_000, action: 'cancelled the report' },
    log.at(-1)!,
  ])
  assert.match(compare(before, touched).text, /you stepped in/)
})

// The risky parts of the drawing: which request a pointer picks, and where a wait starts and ends.

test('a wait is drawn to the end only if it was still seen within a sample of the end', () => {
  const wait = { from: 100_000, to: 920_000, behind: [] }
  assert.equal(blockedUntil(wait, 1_000_000), 1_000_000)
  assert.equal(blockedUntil(wait, 1_000_001), 920_000)
})

test('a wait runs from the first sample that saw it to the last', () => {
  const run = fold(log)
  assert.deepEqual(
    run.requests[0].waits!.map((w) => [w.from, w.to]),
    [[1_520_000, 3_990_000]],
  )
  assert.equal(run.requests[2].waits, undefined)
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
    { ...log[0], settings: { ...settings, scenario: 'INDEX', variant: 'BOTH_SAFER' } } as Event,
    log[1],
    { type: 'JobStarted', t: 1_000_000, job: 'REPORT', attempt: 1 },
    { type: 'JobStarted', t: 1_500_000, job: 'MIGRATION', attempt: 1 },
    { type: 'Sample', t: 1_600_000, took: 900, blocked: { migration: ['report'] } },
  ]
  assert.match(narrate(fold(quiet), 1_600_000).text, /without locking anyone out/)
})

// What the page may claim. It names only a cause it saw; otherwise it says what it saw and that the cause is unknown.

/** One request: due, sent, finished, on a free connection. */
const request = (id: number, due: number, sent: number, end: number): Event[] => [
  { type: 'Due', t: due, id, write: false, row: id, sent },
  { type: 'Started', t: sent + 100, id, lane: id },
  { type: 'Finished', t: end, id, outcome: 'COMPLETED', error: null },
]
const job = (
  t: number,
  end: number,
  kind: 'REPORT' | 'MIGRATION' = 'MIGRATION',
  attempt = 1,
  outcome: 'COMPLETED' | 'LOCK_TIMEOUT' = 'COMPLETED',
): Event[] => [
  { type: 'JobStarted', t, job: kind, attempt },
  { type: 'JobEnded', t: end, job: kind, attempt, outcome, error: null },
]
const ran = (changes: object, ...events: Event[]) =>
  fold([
    { ...log[0], settings: { ...settings, pool: 10, ...changes } } as Event,
    log[1],
    ...inOrder(...events),
    { type: 'RunEnded', t: 9_000_000, status: 'DONE', message: null },
  ])
const headline = (run: Run) => narrate(run, run.now).text

test('latency counts from when a request was due, and over half a second is slow', () => {
  const run = ran(
    {},
    ...request(1, 100_000, 100_000, 600_000),
    ...request(2, 100_000, 100_000, 600_001),
    ...request(3, 100_000, 700_000, 750_000),
    ...samples(40_000, 800_000),
  )
  assert.equal(counts(run, run.now).slow, 2)
  assert.equal(run.requests[2].end! - run.requests[2].due, 650_000)
  assert.match(explain(run, run.requests[2], run.now), /took 650 ms\. It was sent 600 ms late/)
  assert.equal(
    headline(run),
    '2 of 3 requests took more than half a second, none of them mainly because of the migration (cause unknown).',
  )
})

test('a silence in the samples is not laid at the migration, though a try was in front when it began', () => {
  // the migration is seen holding up one request, then nothing answers for 1.5 s
  const run = ran(
    {},
    ...job(1_500_000, 3_200_000),
    ...request(1, 1_550_000, 1_550_000, 3_100_000),
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 1_600_000, { r1: ['migration'] }),
    ...samples(3_100_000, 3_400_000),
  )
  assert.deepEqual(run.stalls.length, 1)
  assert.equal(cause(run, run.requests[0], run.now), undefined)
  assert.equal(
    headline(run),
    '1 of 1 requests took more than half a second, none of them mainly because of the migration (the app or the database stopped answering for about 1.5 s).',
  )
  assert.match(explain(run, run.requests[0], run.now), /stopped answering for about 1\.5 s/)
})

test('when some were held by the migration and others not, the headline gives two numbers', () => {
  const run = ran(
    {},
    ...job(1_500_000, 2_605_000),
    ...request(1, 1_520_000, 1_520_000, 2_610_000),
    ...request(2, 3_000_000, 3_600_000, 3_610_000),
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 2_600_000, { r1: ['migration'] }),
    ...samples(2_640_000, 3_700_000),
  )
  assert.equal(
    headline(run),
    '1 of 2 requests took more than half a second because of the migration, 1 more for another reason (cause unknown).',
  )
})

test('a session from outside the run is named as one, and the migration is not said to have the table', () => {
  const run = ran(
    {},
    ...job(1_500_000, 3_000_000),
    ...request(1, 1_550_000, 1_550_000, 3_010_000),
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 2_960_000, { migration: ['outside'], r1: ['outside'] }),
  )
  const during = narrate(run, 2_000_000)
  assert.match(during.text, /waiting for a session from outside this run/)
  assert.equal(
    explainMigration(run, 2_000_000),
    'The migration has waited 500 ms for a session from outside this run.',
  )
  assert.match(explain(run, run.requests[0], run.now), /behind a session from outside this run\./)
  assert.match(headline(run), /\(they waited behind a session from outside this run\)/)
  assert.deepEqual(chain('r1', { r1: ['r2', 'outside'] }), ['outside'])
  assert.deepEqual(chain('r1', { r1: ['outside', 'migration'] }), ['migration'])
})

test('a wait that was not seen again is over, and a wait that stopped is not joined to the next', () => {
  const run = ran(
    {},
    ...job(1_500_000, 3_000_000),
    ...request(1, 1_550_000, 1_550_000, 3_010_000),
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 1_640_000, { r1: ['migration'] }),
    ...samples(1_680_000, 1_880_000),
    ...samples(1_920_000, 1_960_000, { r1: ['migration'] }),
    ...samples(2_000_000, 3_000_000),
  )
  assert.deepEqual(
    run.requests[0].waits!.map((w) => [w.from, w.to]),
    [
      [1_560_000, 1_640_000],
      [1_920_000, 1_960_000],
    ],
  )
  assert.equal(counts(run, 1_780_000).stuck, 0)
})

test('"ran for" leaves out every wait, so a route that waits twice is not said to have run through them', () => {
  const run = ran(
    { variant: 'BOTH_SAFER' },
    ...job(1_500_000, 3_500_000),
    ...request(1, 1_520_000, 1_520_000, 2_300_000),
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 2_240_000, { migration: ['report'], r1: ['migration'] }),
    ...samples(2_280_000, 2_680_000),
    ...samples(2_720_000, 3_400_000, { migration: ['report'] }),
    ...samples(3_440_000, 3_520_000),
  )
  // 2 s in all, of which 1.36 s were seen waiting and 60 ms passed before the first sample
  assert.match(headline(run), /ran for under 580 ms/)
})

test('a migration that got in on a later try says which, and how long it took from the first', () => {
  const run = ran(
    { variant: 'BOTH_SAFER' },
    ...job(1_500_000, 1_600_000, 'MIGRATION', 1, 'LOCK_TIMEOUT'),
    ...job(2_700_000, 2_710_000, 'MIGRATION', 2),
    ...request(1, 1_000_000, 1_000_000, 1_001_000),
    ...samples(40_000, 3_000_000),
  )
  assert.match(headline(run), /got in on try 2\./)
  assert.match(compare(run, run).detail!, /start to finish: 1\.2 s/)
  // nothing slow on either side: the slowest request is what tells them apart
  assert.match(compare(run, run).text, /the slowest request took 1 ms\./)
  assert.equal(
    migrationOver(
      ran(
        { variant: 'BOTH_SAFER', retries: 1 },
        ...job(1_500_000, 1_600_000, 'MIGRATION', 1, 'LOCK_TIMEOUT'),
      ),
    ),
    false,
  )
})

test('a few stuck requests are not said to hold the whole pool', () => {
  const run = ran({ pool: 10 }, ...request(1, 1_000_000, 1_000_000, 2_000_000))
  Object.assign(run.requests[0], { queued: true, start: 1_900_000, waits: undefined })
  run.jams = [{ t: 1_500_000, stuck: 2, behind: ['migration'] }]
  assert.doesNotMatch(explain(run, run.requests[0], run.now), /connections were held/)
})

test('a run someone stepped into is not said to show what the migration does', () => {
  const run = fold([
    ...log.slice(0, -1),
    { type: 'SteppedIn', t: 4_009_000, action: 'cancelled the report' },
    log.at(-1)!,
  ])
  assert.doesNotMatch(headline(run), /A migration that ran/)
})

test('a failed run never says all went well', () => {
  const run = fold([log[0], log[1], { type: 'RunEnded', t: 1_000, status: 'FAILED', message: 'no' }])
  assert.deepEqual(narrate(run, run.now), { tone: 'jam', text: 'The run failed.', detail: 'no' })
})

test('a run stopped before anything was sent does not claim none of nothing', () => {
  const run = fold([log[0], { type: 'RunEnded', t: 0, status: 'STOPPED', message: null }])
  assert.equal(headline(run), 'Stopped before any request was sent.')
})

test('when Postgres stops answering the sign says so, not that nothing is stuck', () => {
  const run = fold([
    log[0],
    log[1],
    ...samples(40_000, 200_000),
    { type: 'Due', t: 2_000_000, id: 1, write: false, row: 1, sent: 2_000_000 },
  ])
  assert.match(headline(run), /^No answer is coming/)
})

test('two runs that differ in lock_timeout or pool size say so', () => {
  const safer = (changes: object) =>
    ran({ variant: 'BOTH_SAFER', ...changes }, ...request(1, 1_000_000, 1_000_000, 1_001_000))
  const [short, long] = [safer({}), safer({ lockTimeoutMs: 10_000 })]
  assert.match(compare(short, long).text, /^With lock_timeout 100 ms: .* With lock_timeout 10 s: /)
  assert.match(
    compare(short, safer({ pool: 40 })).text,
    /100 ms, 10 connections: .* 100 ms, 40 connections: /,
  )
  assert.match(compare(safer({ retries: 2 }), short).text, /2 retries: .* 6 retries: /)
  assert.match(settingsNote(long.settings!), /lock_timeout 10 s, 6 retries, 10 connections/)
  assert.equal(settingsNote({ ...long.settings!, variant: 'BOTH' }), ', 10 connections')
})

test('the road is closed from the start of a try until it lets go, and the barrier is whole only once it has the table', () => {
  const run = ran(
    {},
    ...job(1_500_000, 3_000_000),
    ...samples(40_000, 1_480_000),
    ...samples(1_520_000, 2_500_000, { migration: ['report'] }),
    ...samples(2_540_000, 3_100_000),
  )
  assert.deepEqual(closures(run, 1_400_000), [])
  assert.deepEqual(closures(run, 2_000_000), [{ from: 1_500_000, to: 2_000_000, got: undefined }])
  assert.deepEqual(closures(run, 2_800_000), [{ from: 1_500_000, to: 2_800_000, got: 2_480_000 }])
  assert.deepEqual(closures(run, run.now), [{ from: 1_500_000, to: 3_000_000, got: 2_480_000 }])
  const concurrent = ran({ scenario: 'INDEX', variant: 'BOTH_SAFER' }, ...job(1_500_000, 3_000_000))
  assert.deepEqual(closures(concurrent, concurrent.now), [])
})

test('the queue counts a car that leaves as another arrives only once', () => {
  const run = fold(log)
  run.requests = [1, 2].map((id) => ({
    id,
    write: false,
    row: 1,
    due: id * 100,
    sent: id * 100,
    start: id * 100 + 100,
    queued: true,
  }))
  assert.equal(worst(run, 1_000), 1)
})

test('playback shows the margin past its moment and can go back', () => {
  const at = replay(log)
  assert.equal(at(1_400_000).migration.length, 1)
  assert.equal(at(4_000_000).report[0].outcome, 'COMPLETED')
  assert.equal(at(1_000_000).migration.length, 0)
})

/** Two connections, both seen stuck behind the migration with a third request queueing, then 1.5 s of silence. */
test('a queue that outlasts a silence is not laid at the migration for the silence', () => {
  const run = ran(
    { pool: 2 },
    ...job(1_500_000, 3_200_000),
    ...request(1, 1_530_000, 1_530_000, 3_100_000),
    ...request(2, 1_540_000, 1_540_000, 3_100_000),
    { type: 'Due', t: 1_550_000, id: 3, write: false, row: 3, sent: 1_550_000 },
    { type: 'Started', t: 3_100_000, id: 3, lane: 0 },
    { type: 'Finished', t: 3_110_000, id: 3, outcome: 'COMPLETED', error: null },
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 1_600_000, { r1: ['migration'], r2: ['migration'] }),
    ...samples(3_100_000, 3_400_000),
  )
  assert.equal(run.requests[2].queued, true)
  assert.equal(cause(run, run.requests[2], run.now), undefined)
})

test("a queue that forms after the migration's has drained is not the migration's", () => {
  const run = ran(
    { pool: 2 },
    ...job(1_500_000, 1_700_000),
    ...request(1, 1_520_000, 1_520_000, 1_710_000),
    ...request(2, 1_530_000, 1_530_000, 1_710_000),
    // later, with the lock long gone: one finds a connection free, then others have to queue
    ...request(3, 4_000_000, 4_000_000, 5_000_000),
    ...request(4, 4_010_000, 4_010_000, 5_000_000),
    { type: 'Due', t: 4_020_000, id: 5, write: false, row: 5, sent: 4_020_000 },
    { type: 'Started', t: 5_000_000, id: 5, lane: 0 },
    { type: 'Finished', t: 5_010_000, id: 5, outcome: 'COMPLETED', error: null },
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 1_680_000, { r1: ['migration'], r2: ['migration'] }),
    ...samples(1_720_000, 5_100_000),
  )
  assert.equal(run.requests[4].queued, true)
  assert.equal(cause(run, run.requests[4], run.now), undefined)
  assert.match(explain(run, run.requests[4], run.now), /no lock explains it/)
})

test('a request the app had not sent yet is not queueing for the pool', () => {
  const run = fold(log)
  run.requests = [{ id: 1, write: false, row: 1, due: 100_000, sent: 700_000, queued: true }]
  assert.equal(counts(run, 400_000).waiting, 0)
  assert.equal(counts(run, 800_000).waiting, 1)
  // a column of the queue for every 10 ms: nobody in it until the request was sent
  const columns = depths(run, 800_000, 100, 1_000_000)
  assert.deepEqual([columns[40], columns[75]], [0, 1])
})

test('a run the server lost is said to be gone, not to be going', () => {
  const run = fold(log.slice(0, 20))
  run.gone = true
  assert.match(headline(run), /^This run is gone/)
})

test('a request seen waiting a little before a silence is not said never to have waited for the migration', () => {
  const run = ran(
    {},
    ...job(1_500_000, 3_200_000),
    ...request(1, 1_550_000, 1_550_000, 3_100_000),
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 1_600_000, { r1: ['migration'] }),
    ...samples(3_100_000, 3_400_000),
  )
  assert.match(explain(run, run.requests[0], run.now), /stuck in Postgres behind the migration/)
  assert.doesNotMatch(headline(run), /seen waiting/)
})

test('a stopped Postgres, where requests fail at once, is not reported as a quiet road', () => {
  const failed: Event[] = [1, 2].flatMap(
    (id) =>
      [
        { type: 'Due', t: 1_500_000 * id, id, write: false, row: id, sent: 1_500_000 * id },
        { type: 'Finished', t: 1_500_000 * id + 1_000, id, outcome: 'FAILED', error: 'refused' },
      ] as Event[],
  )
  const run = fold([log[0], log[1], ...samples(40_000, 200_000), ...failed])
  assert.match(headline(run), /^No answer is coming/)
  assert.match(narrate(run, run.now).detail!, /2 have failed/)
})

test('a session holding up the migration is not said to be holding up the requests behind it', () => {
  const run = ran(
    {},
    ...job(1_500_000, 1_600_000),
    ...request(1, 1_520_000, 1_520_000, 1_900_000),
    ...samples(40_000, 1_520_000),
    ...samples(1_560_000, 1_640_000, { r1: ['migration'], migration: ['outside'] }),
    ...samples(1_680_000, 2_000_000),
  )
  assert.doesNotMatch(narrate(run, 1_610_000).text, /stuck behind a session/)
})

test('the queue draining after the migration is known for what it is, also when the log in hand runs ahead', () => {
  const run = fold(log)
  run.phase = 'running'
  run.settings = { ...settings, pool: 0 }
  run.migration = []
  run.ours = [{ from: 0, to: 1_700_000 }]
  assert.match(narrate(run, 1_650_000).text, /queue is draining/)
  assert.match(narrate(run, 1_750_000).text, /nothing seen says why/)
})

/** The migration from 1.5 s to 4 s, seen waiting until a silence, and what the samples saw after it. */
const silenced = (after: Event[], before = samples(1_520_000, 2_000_000, { migration: ['report'] })) =>
  ran({}, ...job(1_500_000, 4_000_000), ...samples(40_000, 1_480_000), ...before, ...after)
const detail = (run: Run) => narrate(run, run.now).detail!

test('a migration seen waiting on both sides of a silence waited through it', () => {
  const run = silenced([
    ...samples(3_500_000, 3_960_000, { migration: ['report'] }),
    ...samples(4_000_000, 4_200_000),
  ])
  assert.match(detail(run), /The migration waited 2\.4 s for the table/)
})

test('a silence that nothing can fill is not counted either way: the wait is at least what was seen', () => {
  const after = silenced(samples(3_500_000, 4_200_000))
  assert.match(detail(after), /waited at least 480 ms for the table/)
  const before = silenced(
    [...samples(3_500_000, 3_960_000, { migration: ['report'] }), ...samples(4_000_000, 4_200_000)],
    [],
  )
  assert.match(detail(before), /waited at least 440 ms for the table/)
})

test('a silence is not put down to Postgres, since the page cannot tell it from the app', () => {
  const run = fold([log[0], log[1], ...samples(40_000, 200_000)])
  run.now = 2_000_000
  run.phase = 'running'
  assert.equal(narrate(run, run.now).text, 'No answer is coming.')
})

/** A report and a migration, and how each ended. */
const ended = (which: 'REPORT' | 'MIGRATION', outcome: 'FAILED' | 'CANCELLED', error: string): Event[] => [
  { type: 'JobStarted', t: 1_500_000, job: which, attempt: 1 },
  { type: 'JobEnded', t: 2_000_000, job: which, attempt: 1, outcome, error },
]
const killed = 'FATAL: terminating connection due to administrator command\n  Where: somewhere'

test('a migration that failed, or was cancelled from outside, is said to have, with the change not made', () => {
  const failed = ran({}, ...ended('MIGRATION', 'FAILED', killed), ...request(1, 100_000, 100_000, 101_000))
  assert.match(headline(failed), /^The migration failed, so the change was not made\. None of 1 requests/)
  assert.match(detail(failed), /Postgres said: terminating connection due to administrator command\./)
  assert.doesNotMatch(detail(failed), /somewhere/)
  assert.equal(narrate(failed, failed.now).tone, 'jam')
  assert.match(compare(failed, failed).text, /and the migration failed\./)
  const cancelled = ran(
    {},
    ...ended('MIGRATION', 'CANCELLED', 'ERROR: canceling statement due to user request'),
    ...request(1, 100_000, 100_000, 101_000),
  )
  assert.match(
    headline(cancelled),
    /^The migration was cancelled from outside the app, so the change was not made\./,
  )
  assert.doesNotMatch(detail(cancelled), /change was not made/)
})

test('a report that was killed is said to have failed', () => {
  const run = ran({}, ...ended('REPORT', 'FAILED', killed), ...request(1, 100_000, 100_000, 101_000))
  assert.match(headline(run), /^The report failed\./)
  assert.match(detail(run), /Postgres said: terminating connection/)
  assert.match(compare(run, run).text, /and the report failed\./)
})

test('the verdict names a session from outside that the migration was seen waiting for', () => {
  // behind the report as well, which is the blocker the rest of the page follows
  const run = silenced(
    [...samples(2_040_000, 4_200_000)],
    samples(1_520_000, 2_000_000, { migration: ['report', 'outside'] }),
  )
  assert.match(detail(run), /seen waiting for a session from outside this run/)
  assert.doesNotMatch(detail(silenced(samples(2_040_000, 4_200_000))), /outside/)
})
