// The picture of a run, built from its log one event at a time, and the sentences that explain it.

export type Variant = 'REPORT_ONLY' | 'MIGRATION_ONLY' | 'BOTH' | 'BOTH_SAFER'
export type Scenario = 'ADD_COLUMN' | 'INDEX' | 'NOT_NULL' | 'COLUMN_TYPE'

/** What differs between the migrations, in words. `holds`: what it means for traffic while the migration has its lock. */
export const MIGRATIONS: Record<
  Scenario,
  {
    name: string
    holds: string
    note?: string
    safer?: { how: string; title: string; plain: string; retries: boolean; waits?: string; leftover?: string }
  }
> = {
  ADD_COLUMN: {
    name: 'Add a column',
    holds: 'The migration has the table to itself.',
    safer: {
      how: 'with lock_timeout',
      title: 'With lock_timeout',
      plain: 'Without lock_timeout',
      retries: true,
    },
  },
  INDEX: {
    name: 'Create an index',
    holds: 'The index is being built. Reads carry on; updates wait until it is done.',
    safer: {
      how: 'CONCURRENTLY',
      title: 'CONCURRENTLY',
      plain: 'Plain create index',
      retries: false,
      waits:
        'The index is being built without locking anyone out, and has to wait for the report to finish. Traffic carries on.',
      leftover: 'A concurrent build that does not finish leaves an invalid index behind.',
    },
  },
  NOT_NULL: {
    name: 'Set NOT NULL',
    holds: 'The migration has the table to itself.',
    note: 'The check moves the row scan out from under the lock. Its other steps still need the whole table, so it is lock_timeout that keeps a queue from forming there.',
    safer: {
      how: 'through a check',
      title: 'Through a check, with lock_timeout',
      plain: 'Plain SET NOT NULL',
      retries: true,
      leftover: 'Stopping part way can leave the check constraint behind.',
    },
  },
  COLUMN_TYPE: {
    name: "Change a column's type",
    holds: 'The table is being rewritten. Nothing can read or write it until that is done.',
    note: 'There is no easy fix for this one. The whole table is rewritten under the lock, and lock_timeout only limits the wait for that lock, not the rewrite.',
  },
}

/** False for a migration that never makes traffic wait to be let past it. */
export const closesRoad = (s?: Settings) => !(s?.scenario === 'INDEX' && s.variant === 'BOTH_SAFER')
export type Outcome = 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'LOCK_TIMEOUT'

export interface Settings {
  scenario: Scenario
  variant: Variant
  seed: number
  rate: number
  pool: number
  reportSeconds: number
  lockTimeoutMs: number
  retries: number
  sampling: boolean
}

export type Event = { t: number } & (
  | {
      type: 'RunStarted'
      run: number
      settings: Settings
      migrationAtMs: number
      reportAtMs: number
      reportSql: string
      migrationSql: string
    }
  | { type: 'Preparing'; step: string }
  | { type: 'TrafficStarted' }
  | { type: 'Due'; id: number; write: boolean; row: number; sent: number }
  | { type: 'Started'; id: number; lane: number }
  | { type: 'Finished'; id: number; outcome: Outcome; error: string | null }
  | { type: 'JobStarted'; job: 'REPORT' | 'MIGRATION'; attempt: number }
  | { type: 'JobEnded'; job: 'REPORT' | 'MIGRATION'; attempt: number; outcome: Outcome; error: string | null }
  | { type: 'Sample'; took: number; blocked: Record<string, string[]> }
  | { type: 'SteppedIn'; action: string }
  | { type: 'RunEnded'; status: 'DONE' | 'STOPPED' | 'FAILED'; message: string | null }
)

/** A stretch in which lock samples saw something waiting, and who was behind it: its blocker, that one's blocker, and so on. */
export interface Wait {
  from: number
  to: number
  behind: string[]
}
/** Something that ran on a connection and may have been seen waiting for a lock. */
export interface Span {
  start?: number
  end?: number
  outcome?: Outcome
  error?: string | null
  waits?: Wait[]
}
/** `queued`: every connection was taken when it was sent, so it had to wait for one. */
export interface Request extends Span {
  id: number
  write: boolean
  row: number
  due: number
  sent: number
  lane?: number
  queued: boolean
}
export interface Attempt extends Span {
  attempt: number
  start: number
}

export interface Run {
  id: number
  settings?: Settings
  migrationAtMs: number
  reportAtMs: number
  reportSql: string
  migrationSql: string
  phase: 'preparing' | 'running' | 'ended'
  step: string
  /** The latest moment the log knows about. */
  now: number
  requests: Request[]
  /** Sent and not yet finished. `gone`: the server no longer has this run, and it never ended. */
  open: number
  gone?: boolean
  /** `ours`: most connections stuck behind the migration, until one was next found free. `stalls`: the sampler heard nothing. */
  ours: { from: number; to: number }[]
  stalls: { from: number; to: number }[]
  /** The last lock sample, and the last thing Postgres answered at all. */
  sampled: number
  heard: number
  report: Attempt[]
  migration: Attempt[]
  /** For each lock sample that saw requests stuck: how many, and behind what. */
  jams: { t: number; stuck: number; behind: string[] }[]
  steppedIn: string[]
  /** Set once the migration was seen waiting for a session from outside this run. */
  outsider?: boolean
  status?: 'DONE' | 'STOPPED' | 'FAILED'
  message?: string | null
}

export const SLOW = 500_000
/** How far the drawing stays behind the newest event, so a vehicle never grows past its real end. */
export const BEHIND = 120_000
const SAMPLE_GAP = 80_000
/** A silence this long between samples means something stopped; locks are read every 40 ms. */
const STALL = 250_000
/** This long without an answer, and the screen says none is coming. */
const SILENT = 1_000_000

export function emptyRun(id = 0): Run {
  return {
    id,
    migrationAtMs: 1500,
    reportAtMs: 1000,
    reportSql: '',
    migrationSql: '',
    phase: 'preparing',
    step: '',
    now: 0,
    requests: [],
    open: 0,
    ours: [],
    stalls: [],
    sampled: 0,
    heard: 0,
    report: [],
    migration: [],
    jams: [],
    steppedIn: [],
  }
}

export function apply(run: Run, e: Event): void {
  // a request is logged when it is sent: its due time may be long past
  run.now = Math.max(run.now, e.type === 'Due' ? e.sent : e.t)
  switch (e.type) {
    case 'RunStarted':
      Object.assign(run, {
        id: e.run,
        settings: e.settings,
        migrationAtMs: e.migrationAtMs,
        reportAtMs: e.reportAtMs,
        reportSql: e.reportSql,
        migrationSql: e.migrationSql,
      })
      break
    case 'Preparing':
      run.step = e.step
      break
    case 'TrafficStarted':
      run.phase = 'running'
      break
    case 'Due': {
      const queued = run.open++ >= run.settings!.pool
      if (!queued) endOurs(run, e.sent)
      run.requests[e.id - 1] = { id: e.id, write: e.write, row: e.row, due: e.t, sent: e.sent, queued }
      break
    }
    case 'Started':
      Object.assign(run.requests[e.id - 1], { start: e.t, lane: e.lane })
      break
    case 'Finished':
      run.open--
      if (e.outcome === 'COMPLETED') run.heard = e.t
      Object.assign(run.requests[e.id - 1], { end: e.t, outcome: e.outcome, error: e.error })
      break
    case 'JobStarted':
      jobs(run, e.job).push({ attempt: e.attempt, start: e.t })
      break
    case 'JobEnded':
      Object.assign(jobs(run, e.job).at(-1)!, { end: e.t, outcome: e.outcome, error: e.error })
      break
    case 'Sample':
      sample(run, e.t, e.took, e.blocked)
      break
    case 'SteppedIn':
      run.steppedIn.push(e.action)
      break
    case 'RunEnded':
      Object.assign(run, { phase: 'ended', status: e.status, message: e.message })
      break
  }
}

const jobs = (run: Run, job: 'REPORT' | 'MIGRATION') => (job === 'REPORT' ? run.report : run.migration)

/** Follows "blocked by" to the end of the line, preferring the migration, the report and outsiders over requests. */
export function chain(who: string, blocked: Record<string, string[]>): string[] {
  const found: string[] = []
  let by = blocked[who]
  while (by?.length) {
    const next = ['migration', 'report', 'outside'].find((b) => by.includes(b)) ?? by[0]
    if (next === who || found.includes(next)) break
    found.push(next)
    by = blocked[next]
  }
  return found
}

const rank = (behind: string[]) => (behind.includes('migration') ? 10 : 0) + behind.length
/** The fullest answer the samples gave: the last one may catch a queue as it breaks up. */
const fullest = (span: Span) =>
  span.waits!.reduce((a, b) => (rank(b.behind) >= rank(a.behind) ? b : a)).behind

function endOurs(run: Run, at: number) {
  const last = run.ours.at(-1)
  if (last?.to === Infinity) last.to = at
}

function sample(run: Run, t: number, took: number, blocked: Record<string, string[]>) {
  const previous = run.sampled
  if (blocked.migration?.includes('outside') || chain('migration', blocked).includes('outside'))
    run.outsider = true
  // `t` is the middle of the query, so one that hung is seen in how long it took
  if (t + took / 2 - run.sampled > STALL) {
    run.stalls.push({ from: run.sampled, to: t + took / 2 })
    endOurs(run, run.sampled)
  }
  run.sampled = t
  run.heard = t + took / 2
  let stuck = 0,
    ours = 0
  let behind: string[] = []
  for (const who of Object.keys(blocked)) {
    const span: Span | undefined =
      who === 'migration'
        ? run.migration.at(-1)
        : who === 'report'
          ? run.report.at(-1)
          : run.requests[Number(who.slice(1)) - 1]
    if (!span) continue
    const now = chain(who, blocked)
    const waits = (span.waits ??= [])
    const last = waits.at(-1)
    // a migration seen waiting on both sides of a silence is taken to have waited all through it
    const joined = !!last && (t - last.to <= SAMPLE_GAP || (who === 'migration' && last.to === previous))
    if (joined && String(last.behind) === String(now)) last.to = t
    else waits.push({ from: joined ? last.to : t, to: t, behind: now })
    if (who.startsWith('r') && who !== 'report') {
      stuck++
      if (now.includes('migration')) ours++
      if (behind[0] !== 'migration') behind = now
    }
  }
  if (stuck) run.jams.push({ t, stuck, behind })
  if (ours >= run.settings!.pool / 2 && run.ours.at(-1)?.to !== Infinity)
    run.ours.push({ from: t, to: Infinity })
}

/**
 * The picture of a log at any moment. It folds the same events in the same order as the live screen does,
 * up to the same margin past that moment, so it needs nothing but the log.
 */
export function replay(events: Event[]) {
  let run = emptyRun()
  let next = 0
  let last = -Infinity
  return (t: number): Run => {
    if (t < last) [run, next] = [emptyRun(), 0]
    last = t
    while (next < events.length && events[next].t <= t + BEHIND) apply(run, events[next++])
    return run
  }
}

export function fold(events: Event[]): Run {
  const run = emptyRun()
  events.forEach((e) => apply(run, e))
  return run
}

/** Where a stretch of lock waiting stops. One that ran to within a sample of the end lasted to the end. */
export const blockedUntil = (wait: Wait, end: number) => (end - wait.to <= SAMPLE_GAP ? end : wait.to)
const overlap = (from: number, to: number, spans: { from: number; to: number }[]) =>
  spans.reduce((sum, s) => sum + Math.max(0, Math.min(to, s.to) - Math.max(from, s.from)), 0)

/** From the moment it was due, whether or not it has finished. */
export const latency = (r: Request, now: number) => Math.min(r.end ?? now, now) - r.due

export function counts(run: Run, now: number) {
  let waiting = 0,
    running = 0,
    stuck = 0,
    slow = 0,
    failed = 0,
    cancelled = 0,
    completed = 0,
    sent = 0
  let slowest: Request | undefined
  for (const r of run.requests) {
    if (!r || r.due > now) continue
    sent++
    if (r.end === undefined || r.end > now) {
      if (r.queued && (r.start === undefined || r.start > now)) waiting += r.sent <= now ? 1 : 0
      else {
        running++
        if (waitingAt(run, r, now)) stuck++
      }
    } else if (r.outcome === 'FAILED') failed++
    else if (r.outcome === 'CANCELLED') cancelled++
    else completed++
    if (latency(r, now) > SLOW) slow++
    if (!slowest || latency(r, now) > latency(slowest, now)) slowest = r
  }
  return { sent, waiting, running, stuck, slow, failed, cancelled, completed, slowest }
}

export function duration(us: number): string {
  if (us < 1000) return `${(us / 1000).toFixed(1)} ms`
  if (us < 1_000_000) return `${Math.round(us / 1000)} ms`
  return `${(us / 1_000_000).toFixed(1)} s`
}

export const number = (n: number) => n.toLocaleString('en-IN')

const NAMES: Record<string, string> = {
  migration: 'the migration',
  report: 'the report',
  outside: 'a session from outside this run',
  other: 'a request the sample could not name',
}
const name = (who: string) => NAMES[who] ?? `request ${who.slice(1)}`

function behindPhrase(behind: string[], live: boolean): string {
  const [first, ...rest] = behind
  if (!first) return 'something the sample could not name'
  const [waits, holds] = live
    ? ['is waiting for', 'is still running']
    : ['was waiting for', 'had not finished']
  if (rest.length) return `${name(first)}, which ${waits} ${rest.map(name).join(`, which ${waits} `)}`
  if (first === 'report') return `the report, which ${holds}`
  return name(first)
}

export interface Story {
  tone: 'calm' | 'jam' | 'over'
  text: string
  detail?: string
}

const cancelledByUser = (run: Run) => run.steppedIn.includes('cancelled the migration')

/** True once no further attempt is coming. */
export function migrationOver(run: Run, now = Infinity): boolean {
  const last = run.migration.filter((a) => a.start <= now).at(-1)
  if (!last?.outcome || last.end! > now) return false
  if (last.outcome !== 'LOCK_TIMEOUT') return true
  return cancelledByUser(run) || last.attempt > run.settings!.retries
}

/** The wait a span is in at this moment, as far as the samples have got. */
function waitingAt(run: Run, span: Span, now: number): Wait | undefined {
  const wait = span.waits?.filter((w) => w.from <= now).at(-1)
  return wait && Math.min(now, run.sampled) - wait.to <= SAMPLE_GAP ? wait : undefined
}

/** The one reading of the migration's state, for the sign, its trace and the road. */
export function migrationState(run: Run, now: number) {
  const last = run.migration.filter((a) => a.start <= now).at(-1)
  const live = !!last && (last.end === undefined || last.end > now)
  const waiting = live ? waitingAt(run, last, now) : undefined
  // in front of the traffic it has waited since it asked; a concurrent build only since it was first seen to
  const waited = waiting ? now - (closesRoad(run.settings) ? last!.start : last!.waits![0].from) : 0
  return { last, live, waiting, waited }
}

/** When the road was closed: from each try's start until it let go. `got`: from when it had the table. */
export function closures(run: Run, now: number): { from: number; to: number; got?: number }[] {
  if (!closesRoad(run.settings)) return []
  return run.migration
    .filter((m) => m.start <= now)
    .map((m) => {
      const ended = m.end !== undefined && m.end <= now
      const seen = m.waits?.filter((w) => w.from <= now).at(-1)?.to
      const got = ended
        ? m.outcome === 'COMPLETED'
          ? (seen ?? m.start)
          : undefined
        : waitingAt(run, m, now)
          ? undefined
          : (seen ?? (now - m.start > SAMPLE_GAP ? m.start : undefined))
      return { from: m.start, to: ended ? m.end! : now, got }
    })
}

/** The jam in the lock samples during a request's wait for a connection, the fullest one. */
function jamWhileQueued(run: Run, r: Request, now: number) {
  return run.jams.filter((j) => j.t >= r.sent && j.t <= (r.start ?? now)).sort((a, b) => b.stuck - a.stuck)[0]
}

/** How long the migration held a request up: by its lock, and through a pool it had filled. Nothing else is its doing. */
function blame(run: Run, r: Request, now: number) {
  const end = Math.min(r.end ?? now, now)
  const lock = overlap(
    0,
    end,
    (r.waits ?? [])
      .filter((w) => w.behind.includes('migration'))
      .map((w) => ({ from: w.from, to: blockedUntil(w, end) })),
  )
  return { lock, pool: r.queued ? overlap(r.sent, Math.min(r.start ?? end, end), run.ours) : 0 }
}

/** The migration made a request slow if its share was enough for that by itself, or was most of the time. */
export function cause(run: Run, r: Request, now: number): 'lock' | 'pool' | undefined {
  const { lock, pool } = blame(run, r, now)
  if (lock + pool > SLOW || lock + pool > latency(r, now) / 2) return lock >= pool ? 'lock' : 'pool'
}

/** Why requests the migration did not hold up were slow, as far as anything was seen. */
function otherReason(run: Run, others: Request[]): string {
  const most = (test: (r: Request) => boolean | undefined) => others.filter(test).length * 2 > others.length
  if (
    most(
      (r) =>
        r.waits?.some((w) => w.behind.includes('outside')) ||
        jamWhileQueued(run, r, run.now)?.behind.includes('outside'),
    )
  ) {
    return 'they waited behind a session from outside this run'
  }
  if (most((r) => overlap(r.due, r.end ?? run.now, run.stalls) > 0)) {
    return `the app or the database stopped answering for about ${duration(Math.max(...run.stalls.map((s) => s.to - s.from)))}`
  }
  return 'cause unknown'
}

/** A job that neither finished nor gave up, and that nobody here cancelled: what became of it. */
function mishap(run: Run, job: 'report' | 'migration') {
  const last = run[job].at(-1)
  const ours = run.steppedIn.includes(`cancelled the ${job}`) || run.steppedIn.includes('stopped the run')
  const how =
    last?.outcome === 'FAILED'
      ? 'failed'
      : last?.outcome === 'CANCELLED' && !ours
        ? 'was cancelled from outside the app'
        : undefined
  // the first line of what Postgres said, without its severity
  const error = last?.error?.split('\n')[0].replace(/^[A-Z]+: /, '')
  return how ? { job, how, error } : undefined
}

/** How a run ended, in the numbers that can be compared. */
export function outcome(run: Run) {
  const c = counts(run, run.now)
  const last = run.migration.at(-1)
  const cancelled =
    !!last && (last.outcome === 'CANCELLED' || cancelledByUser(run)) && last.outcome !== 'COMPLETED'
  const slowRequests = run.requests.filter((r) => r && latency(r, run.now) > SLOW)
  return {
    ...c,
    slowestTime: c.slowest ? latency(c.slowest, run.now) : 0,
    held: slowRequests.filter((r) => cause(run, r, run.now)).length,
    others: slowRequests.filter((r) => !cause(run, r, run.now)),
    cancelledMigration: cancelled,
    reportMishap: mishap(run, 'report'),
    migrationMishap: mishap(run, 'migration'),
    gaveUp: last?.outcome === 'LOCK_TIMEOUT' && !cancelled,
    /** Requests seen waiting behind the migration, slow or not. */
    touched: run.requests.filter((r) => r && (({ lock, pool }) => lock + pool > 0)(blame(run, r, run.now)))
      .length,
    /** From the first try to the end of the last. */
    took: last?.outcome === 'COMPLETED' ? last.end! - run.migration[0].start : undefined,
  }
}

const slowLine = (slow: number, sent: number) =>
  slow
    ? `${number(slow)} of ${number(sent)} requests took more than half a second`
    : `none of ${number(sent)} requests took more than half a second`

const sentence = (text: string) => `${text[0].toUpperCase()}${text.slice(1)}.`

/** What is happening, in words a person who has never heard of a lock queue can follow. */
export function narrate(run: Run, now: number): Story {
  if (run.gone)
    return {
      tone: 'jam',
      text: 'This run is gone: the server restarted before it ended.',
      detail: 'What is drawn is as far as it got. Start again.',
    }
  if (run.phase === 'preparing') return { tone: 'calm', text: run.step ? `${run.step}.` : 'Getting ready.' }
  if (run.phase === 'ended' && now >= run.now) return verdict(run)
  const c = counts(run, now)
  // the log in hand runs a little past `now`, so nothing that begins or ends later may be read
  const report = run.report.filter((a) => a.start <= now).at(-1)
  const { last: migration, live, waiting } = migrationState(run, now)
  if (run.settings!.sampling && now - run.heard > SILENT) {
    return {
      tone: 'jam',
      text: 'No answer is coming.',
      detail: `Nothing for ${duration(now - run.heard)}. ${number(c.waiting + c.running)} requests are waiting, ${number(c.failed)} have failed.`,
    }
  }
  const slowest = c.slowest ? latency(c.slowest, now) : 0

  const detail =
    `At this moment ${number(c.stuck)} are stuck in Postgres and ${number(c.waiting)} are waiting for a connection` +
    (slowest > SLOW ? `; the longest has waited ${duration(slowest)}.` : '.')
  const calm = (text: string): Story => ({ tone: 'calm', text, detail })
  const jam = (text: string): Story => ({ tone: 'jam', text, detail })
  const words = MIGRATIONS[run.settings!.scenario]
  const closes = closesRoad(run.settings)
  const stuckBehind = (who: string) =>
    run.requests.some(
      (r) =>
        r &&
        (r.end ?? Infinity) > now &&
        waitingAt(run, r, now)
          ?.behind.slice(0, who === 'outside' ? 1 : undefined)
          .includes(who),
    )
  if (waiting) {
    const forIt =
      String(waiting.behind) === 'report' ? 'the report to finish' : behindPhrase(waiting.behind, true)
    if (!closes)
      return calm(
        forIt === 'the report to finish'
          ? words.safer!.waits!
          : `The index build is waiting for ${forIt}. Traffic carries on.`,
      )
    const text = stuckBehind('migration')
      ? `The migration needs the table to itself and is waiting for ${forIt}. Every new request lines up behind the migration.`
      : `The migration needs the table to itself, so it is waiting for ${forIt}.`
    return jam(text)
  }
  if (stuckBehind('outside')) return jam('Requests are stuck behind a session from outside this run.')
  if (live && !closes) return calm('The index is being built without locking anyone out. Traffic carries on.')
  if (migration?.outcome === 'LOCK_TIMEOUT' && !live) {
    const next = migrationOver(run, now)
      ? 'It will not try again, so the change is not made.'
      : 'It will try again.'
    return calm(
      `The migration stopped waiting after ${run.settings!.lockTimeoutMs} ms so that traffic could pass. ${next}`,
    )
  }
  if (live && stuckBehind('migration')) return jam(words.holds)
  if (c.waiting > run.settings!.pool) {
    return jam(
      // the log in hand runs ahead: only a queue that has formed by now, with the migration gone
      !live && run.ours.some((o) => o.from <= now && o.to > now)
        ? 'The road is open again and the queue is draining.'
        : 'Requests are queueing for a connection, and nothing seen says why.',
    )
  }
  if (report && (report.end ?? Infinity) > now && !migration)
    return calm('A report is reading the whole table. Traffic drives past it.')
  if (!live && migration?.outcome === 'COMPLETED') return calm('The migration is done. Traffic is flowing.')
  return calm(`${run.settings!.rate} requests a second are arriving.`)
}

function verdict(run: Run): Story {
  if (run.status === 'FAILED')
    return { tone: 'jam', text: 'The run failed.', detail: run.message ?? undefined }
  const o = outcome(run)
  if (!o.sent && run.status === 'STOPPED')
    return { tone: 'calm', text: 'Stopped before any request was sent.' }
  const first = run.migration[0]
  const last = run.migration.at(-1)
  // what is left of the last try once the waits the samples saw are taken out, so an upper bound
  const waits = last?.waits ?? []
  const seen = waits.reduce((sum, w) => sum + w.to - w.from, 0)
  // a silence with no sighting on both sides of it: it may have been waiting then, or running
  const blind =
    !!waits.length &&
    run.stalls.some(
      (s) =>
        overlap(last!.start, waits[0].from, [s]) > STALL ||
        overlap(waits.at(-1)!.to, last!.end ?? run.now, [s]) > STALL,
    )
  const worked =
    last?.outcome === 'COMPLETED'
      ? Math.max(last.end! - (blind ? last.start : (waits[0]?.from ?? last.start)) - seen, 1000)
      : 0
  const ran = worked ? duration(worked) : ''
  const stepped = run.steppedIn.length > 0
  const why = o.others.length ? otherReason(run, o.others) : ''
  const parts: string[] = []
  let text = sentence(slowLine(o.slow, o.sent))
  let said = false
  if (o.gaveUp) {
    text = `The migration gave up after ${run.migration.length} ${run.migration.length === 1 ? 'try' : 'tries'}, so the change was not made. ${text}`
  } else if (!stepped && o.held && o.others.length) {
    text = `${number(o.held)} of ${number(o.sent)} requests took more than half a second because of the migration, ${number(o.others.length)} more for another reason (${why}).`
    said = true
  } else if (!stepped && o.held && ran) {
    text = `A migration that ran for under ${ran} made ${number(o.held)} of ${number(o.sent)} requests take more than half a second.`
  } else if (!stepped && o.others.length) {
    text = `${sentence(slowLine(o.slow, o.sent)).slice(0, -1)}, none of them mainly because of the migration (${why}).`
    said = true
  } else if (ran && !o.slow && run.migration.length > 1)
    text = `${text} The migration got in on try ${run.migration.length}.`
  parts.push(`The slowest took ${duration(o.slowestTime)}.`)
  if (ran && !closesRoad(run.settings)) {
    parts.push(`The migration took ${duration(last!.end! - first.start)} in all, including its wait.`)
    if (!o.touched) parts.push('No request was seen waiting behind it.')
  } else if (ran) {
    if (waits.length && run.migration.length === 1)
      parts.push(
        `The migration waited ${blind ? 'at least ' : ''}${duration(blind ? seen : last!.end! - last!.start - worked)} for the table.`,
      )
    if (run.migration.length > 1)
      parts.push(`It got in ${duration(last!.end! - first.start)} after its first try.`)
    if (!text.includes('ran for under')) parts.push(`It ran for under ${ran}.`)
  }
  if (run.outsider) parts.push('The migration was seen waiting for a session from outside this run.')
  if (!o.slow && o.touched)
    parts.push(`${number(o.touched)} requests waited behind the migration, none for more than half a second.`)
  if (why && !said)
    parts.push(`${number(o.others.length)} of the slow ones were not mainly the migration's doing (${why}).`)
  if (o.cancelledMigration && !o.migrationMishap)
    parts.push('The migration was cancelled, so the change was not made.')
  const leftover =
    run.settings!.variant === 'BOTH_SAFER' && MIGRATIONS[run.settings!.scenario].safer!.leftover
  if (leftover && (o.cancelledMigration || o.gaveUp || o.migrationMishap)) parts.push(leftover)
  // what went wrong leads: the report first, so that the migration ends up in front of it
  const mishaps = [o.reportMishap, o.migrationMishap].filter((x) => x !== undefined)
  for (const { job, how, error } of mishaps) {
    text = `The ${job} ${how}${job === 'migration' ? ', so the change was not made' : ''}. ${text}`
    if (error) parts.push(`Postgres said: ${error}.`)
  }
  if (o.failed) parts.push(`${number(o.failed)} requests failed.`)
  if (o.cancelled) parts.push(`${number(o.cancelled)} requests were cancelled.`)
  if (stepped) parts.push(`You stepped in: you ${run.steppedIn.join(', then ')}.`)
  const tone = o.slow || o.gaveUp || mishaps.length ? 'jam' : 'over'
  return { tone, text, detail: parts.join(' ') }
}

/** Why two finished runs cannot be set against each other, or undefined if they can. */
export function notComparable(a: Run, b: Run): string | undefined {
  if (a.status !== 'DONE' || b.status !== 'DONE') return 'one of them did not run to the end'
  if (a.steppedIn.length || b.steppedIn.length) return 'you stepped in during one of them'
  if (a.settings!.scenario !== b.settings!.scenario) return 'they ran different migrations'
  const same =
    a.requests.length === b.requests.length &&
    a.requests.every(
      (r, i) => r.due === b.requests[i].due && r.write === b.requests[i].write && r.row === b.requests[i].row,
    )
  if (!same) return 'they were not sent the same traffic'
}

/** Whether a run's migration gave up on its lock and tried again; only then do lock_timeout and retries mean anything. */
export const retrying = (s: Settings) => s.variant === 'BOTH_SAFER' && !!MIGRATIONS[s.scenario].safer?.retries
const timeout = (ms: number) => (ms < 1000 ? `${ms} ms` : `${ms / 1000} s`)
/** The settings that can change a result without changing the traffic, for a label. */
export const settingsNote = (s: Settings) =>
  `${retrying(s) ? `, lock_timeout ${timeout(s.lockTimeoutMs)}, ${s.retries} retries` : ''}, ${s.pool} connections`

/** What to call a run when it stands beside another. */
export function title(run: Run, other: Run): string {
  const s = run.settings!
  const o = other.settings
  const { name, safer } = MIGRATIONS[s.scenario]
  let text =
    o && o.scenario !== s.scenario
      ? name
      : s.variant === 'BOTH'
        ? o?.variant === 'BOTH_SAFER'
          ? safer!.plain
          : 'Both'
        : s.variant === 'BOTH_SAFER'
          ? safer!.title
          : s.variant === 'REPORT_ONLY'
            ? 'Report only'
            : 'Migration only'
  if (retrying(s)) text += ` ${timeout(s.lockTimeoutMs)}`
  if (o && retrying(s) && retrying(o) && o.retries !== s.retries) text += `, ${s.retries} retries`
  if (o && o.pool !== s.pool) text += `, ${s.pool} connections`
  return text
}

/** Two finished runs of the same traffic, one sentence each. */
export function compare(before: Run, after: Run): Story {
  const why = notComparable(before, after)
  if (why) return { tone: 'calm', text: `These two runs cannot be compared: ${why}.` }
  const [a, b] = [outcome(before), outcome(after)]
  // with nothing slow on either side, the slowest request is the only difference there is
  const dull = !a.slow && !b.slow
  const line = (run: Run, o: typeof a, other: Run) =>
    `${title(run, other)}: ${dull ? `the slowest request took ${duration(o.slowestTime)}` : slowLine(o.slow, o.sent)}${o.gaveUp ? ', and the migration gave up' : ''}${[
      o.reportMishap,
      o.migrationMishap,
    ]
      .map((x) => (x ? `, and the ${x.job} ${x.how}` : ''))
      .join('')}.`
  return {
    tone: [a, b].some((o) => o.gaveUp || o.reportMishap || o.migrationMishap) ? 'jam' : 'over',
    text: `${line(before, a, after)} ${line(after, b, before)}`,
    detail:
      `The same ${number(a.sent)} requests, one run after the other. ` +
      (dull
        ? 'None took more than half a second.'
        : `Slowest: ${duration(a.slowestTime)} and ${duration(b.slowestTime)}.`) +
      (a.others.length || b.others.length
        ? ` Not all of that is the migration's doing: ${number(a.others.length)} and ${number(b.others.length)} of the slow ones were not mainly its doing.`
        : '') +
      (a.took && b.took
        ? ` The migration, start to finish: ${duration(a.took)} and ${duration(b.took)}.`
        : ''),
  }
}

/** One request, and what was holding it, in plain words. */
export function explain(run: Run, r: Request, now: number): string {
  const live = r.end === undefined || r.end > now
  const what = `Request ${r.id}, ${r.write ? 'updating' : 'reading'} order ${r.row}`
  const total = latency(r, now)
  const parts = [
    live
      ? `${what}, has been going for ${duration(total)}.`
      : `${what}, took ${duration(total)}${r.outcome === 'COMPLETED' ? '' : ` and ${r.outcome === 'FAILED' ? 'failed' : 'was cancelled'}`}.`,
  ]
  const queued = r.queued ? Math.max(0, Math.min(r.start ?? r.end ?? now, now) - r.sent) : 0
  const waited = queued > 50_000
  if (r.sent - r.due > 50_000)
    parts.push(`It was sent ${duration(r.sent - r.due)} late: the app had not got to it.`)
  const stall = run.stalls
    .filter((s) => overlap(r.due, Math.min(r.end ?? now, now), [s]) > 0)
    .map((s) => s.to - s.from)
  if (stall.length)
    parts.push(
      `Meanwhile the app or the database stopped answering for about ${duration(Math.max(...stall))}.`,
    )
  if (waited) {
    const jam = jamWhileQueued(run, r, now)
    const pool = run.settings!.pool
    const why =
      jam && jam.stuck >= pool * 0.8
        ? `, because ${jam.stuck >= pool ? `all ${pool}` : `${jam.stuck} of the ${pool}`} connections were held by requests stuck behind ${behindPhrase(jam.behind, false)}`
        : blame(run, r, now).pool
          ? ', behind the queue that built up while the migration held everyone else'
          : '; no lock explains it'
    const share =
      live && r.start === undefined
        ? 'All of that has been'
        : queued > total * 0.9
          ? 'Nearly all of that was'
          : `${duration(queued)} of that was`
    parts.push(`${share} waiting for a free connection${why}.`)
  }
  if (r.waits && r.waits[0].from <= now) {
    const stillStuck = live && !!waitingAt(run, r, now)
    parts.push(
      `${waited ? 'Then it' : 'It'} ${stillStuck ? 'is stuck' : 'was stuck'} in Postgres behind ${behindPhrase(fullest(r), stillStuck)}.`,
    )
  } else if (r.start !== undefined && r.start <= now) {
    const held = Math.min(r.end ?? now, now) - r.start
    if (held > SAMPLE_GAP)
      parts.push(
        `It ${live ? 'has spent' : 'spent'} ${duration(held)} on its connection and was never seen waiting for a lock, so no lock explains that time.`,
      )
    else if (held > 40_000)
      parts.push(
        `It spent ${duration(held)} on its connection, too short for the lock samples to be sure why.`,
      )
    else if (!waited && !live) parts.push('It was never seen waiting for a lock.')
  }
  if (r.error && !live) parts.push(r.error)
  return parts.join(' ')
}

export function explainMigration(run: Run, now: number): string {
  const { last, live, waiting, waited } = migrationState(run, now)
  if (!last) return 'The migration has not started yet.'
  const tries = run.migration.length > 1 ? ` This was try ${last.attempt}.` : ''
  if (live) {
    return waiting
      ? `The migration has waited ${duration(waited)} for ${behindPhrase(waiting.behind, true)}.${tries}`
      : `The migration is running.${tries}`
  }
  const behind = last.waits
    ? `It waited behind ${behindPhrase(fullest(last), false)}.`
    : 'It was never seen waiting.'
  const ending = {
    COMPLETED: 'finished',
    FAILED: 'failed',
    CANCELLED: 'was cancelled',
    LOCK_TIMEOUT: 'gave up (lock_timeout)',
  }[last.outcome!]
  return `The migration ${ending} after ${duration(last.end! - last.start)}. ${behind}${tries}`
}
