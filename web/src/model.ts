// The picture of a run, built from its log one event at a time, and the sentences that explain it.

export type Variant = 'REPORT_ONLY' | 'MIGRATION_ONLY' | 'BOTH' | 'BOTH_SAFER'
export type Scenario = 'ADD_COLUMN' | 'INDEX' | 'NOT_NULL' | 'COLUMN_TYPE'

/** What differs between the migrations, in words. `holds`: what it means for traffic while the migration has its lock. */
export const MIGRATIONS: Record<Scenario, {
  name: string; holds: string; note?: string
  safer?: { how: string; title: string; plain: string; retries: boolean; waits?: string; leftover?: string }
}> = {
  ADD_COLUMN: {
    name: 'Add a column', holds: 'The migration has the table to itself.',
    safer: { how: 'with lock_timeout', title: 'With lock_timeout', plain: 'Without lock_timeout', retries: true },
  },
  INDEX: {
    name: 'Create an index', holds: 'The index is being built. Reads carry on; updates wait until it is done.',
    safer: { how: 'CONCURRENTLY', title: 'CONCURRENTLY', plain: 'Plain create index', retries: false,
      waits: 'The index is being built without locking anyone out, and has to wait for the report to finish. Traffic carries on.',
      leftover: 'A concurrent build that does not finish leaves an invalid index behind.' },
  },
  NOT_NULL: {
    name: 'Set NOT NULL', holds: 'The migration has the table to itself.',
    note: 'The check moves the row scan out from under the lock. Its other steps still need the whole table, so it is lock_timeout that keeps a queue from forming there.',
    safer: { how: 'through a check', title: 'Through a check, with lock_timeout', plain: 'Plain SET NOT NULL', retries: true,
      leftover: 'Stopping part way can leave the check constraint behind.' },
  },
  COLUMN_TYPE: {
    name: "Change a column's type", holds: 'The table is being rewritten. Nothing can read or write it until that is done.',
    note: 'There is no easy fix for this one. The whole table is rewritten under the lock, and lock_timeout only limits the wait for that lock, not the rewrite.',
  },
}

/** False for a migration that never makes traffic wait to be let past it. */
export const closesRoad = (s?: Settings) => !(s?.scenario === 'INDEX' && s.variant === 'BOTH_SAFER')
export type Outcome = 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'LOCK_TIMEOUT'

export interface Settings {
  scenario: Scenario; variant: Variant; seed: number; rate: number; pool: number; reportSeconds: number
  lockTimeoutMs: number; retries: number; sampling: boolean
}

export type Event = { t: number } & (
  | { type: 'RunStarted'; run: number; settings: Settings; migrationAtMs: number; reportAtMs: number; reportSql: string; migrationSql: string }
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

/** Something that ran on a connection and may have been seen waiting for a lock. */
export interface Span {
  start?: number; end?: number; outcome?: Outcome; error?: string | null
  blockedFrom?: number; blockedTo?: number
  /** Who it was behind when last seen: its blocker, then that one's blocker, and so on. */
  behind?: string[]
}
/** `queued`: every connection was taken when it was sent, so it had to wait for one. */
export interface Request extends Span {
  id: number; write: boolean; row: number; due: number; lane?: number
  queued: boolean
  /** Sent while the queue that built up behind the migration had not yet emptied. */
  backlog: boolean
}
export interface Attempt extends Span { attempt: number; start: number }

export interface Run {
  id: number
  settings?: Settings
  migrationAtMs: number; reportAtMs: number; reportSql: string; migrationSql: string
  phase: 'preparing' | 'running' | 'ended'
  step: string
  /** The latest moment the log knows about. */
  now: number
  requests: Request[]
  /** Sent and not yet finished. */
  open: number
  /** True from the moment requests are seen behind the migration until a request next finds a free connection. */
  backlog: boolean
  report: Attempt[]
  migration: Attempt[]
  /** For each lock sample that saw requests stuck: how many, and behind what. */
  jams: { t: number; stuck: number; behind: string[] }[]
  steppedIn: string[]
  status?: 'DONE' | 'STOPPED' | 'FAILED'
  message?: string | null
}

export const SLOW = 500_000
/** How far the drawing stays behind the newest event, so a vehicle never grows past its real end. */
export const BEHIND = 120_000
const SAMPLE_GAP = 80_000

export function emptyRun(id = 0): Run {
  return {
    id, migrationAtMs: 1500, reportAtMs: 1000, reportSql: '', migrationSql: '', phase: 'preparing', step: '',
    now: 0, requests: [], open: 0, backlog: false, report: [], migration: [], jams: [], steppedIn: [],
  }
}

export function apply(run: Run, e: Event): void {
  if (e.t > run.now && e.type !== 'Due') run.now = e.t
  switch (e.type) {
    case 'RunStarted':
      Object.assign(run, { id: e.run, settings: e.settings, migrationAtMs: e.migrationAtMs, reportAtMs: e.reportAtMs, reportSql: e.reportSql, migrationSql: e.migrationSql })
      break
    case 'Preparing': run.step = e.step; break
    case 'TrafficStarted': run.phase = 'running'; break
    case 'Due': {
      const queued = run.open++ >= run.settings!.pool
      run.backlog &&= queued
      run.requests[e.id - 1] = { id: e.id, write: e.write, row: e.row, due: e.t, queued, backlog: run.backlog }
      break
    }
    case 'Started': Object.assign(run.requests[e.id - 1], { start: e.t, lane: e.lane }); break
    case 'Finished': run.open--; Object.assign(run.requests[e.id - 1], { end: e.t, outcome: e.outcome, error: e.error }); break
    case 'JobStarted': jobs(run, e.job).push({ attempt: e.attempt, start: e.t }); break
    case 'JobEnded': Object.assign(jobs(run, e.job).at(-1)!, { end: e.t, outcome: e.outcome, error: e.error }); break
    case 'Sample': sample(run, e.t, e.blocked); break
    case 'SteppedIn': run.steppedIn.push(e.action); break
    case 'RunEnded': Object.assign(run, { phase: 'ended', status: e.status, message: e.message }); break
  }
}

const jobs = (run: Run, job: 'REPORT' | 'MIGRATION') => (job === 'REPORT' ? run.report : run.migration)

/** Follows "blocked by" to the end of the line, preferring the migration and the report over other requests. */
export function chain(who: string, blocked: Record<string, string[]>): string[] {
  const found: string[] = []
  let by = blocked[who]
  while (by?.length) {
    const next = by.find((b) => b === 'migration') ?? by.find((b) => b === 'report') ?? by[0]
    if (next === who || found.includes(next)) break
    found.push(next)
    by = blocked[next]
  }
  return found
}

const rank = (behind: string[]) => (behind.includes('migration') ? 10 : 0) + behind.length

function sample(run: Run, t: number, blocked: Record<string, string[]>) {
  let stuck = 0
  let behind: string[] = []
  for (const who of Object.keys(blocked)) {
    const span: Span | undefined = who === 'migration' ? run.migration.at(-1)
      : who === 'report' ? run.report.at(-1) : run.requests[Number(who.slice(1)) - 1]
    if (!span) continue
    span.blockedFrom ??= t
    span.blockedTo = t
    const behindNow = chain(who, blocked)
    // keep the fullest answer: the last sample may catch the queue as it breaks up
    if (!span.behind || rank(behindNow) >= rank(span.behind)) span.behind = behindNow
    if (who.startsWith('r') && who !== 'report') {
      stuck++
      if (behind[0] !== 'migration') behind = span.behind
    }
  }
  if (stuck) {
    run.jams.push({ t, stuck, behind })
    if (behind.includes('migration')) run.backlog = true
  }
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

/** Where a span's stretch of lock waiting stops being drawn. A wait that ran to within a sample of the end lasted to the end. */
export function blockedUntil(span: Span, now: number): number {
  const end = span.end ?? now
  return end - span.blockedTo! <= SAMPLE_GAP ? end : span.blockedTo!
}

/** From the moment it was due, whether or not it has finished. */
export const latency = (r: Request, now: number) => Math.min(r.end ?? now, now) - r.due

export function counts(run: Run, now: number) {
  let waiting = 0, running = 0, stuck = 0, slow = 0, failed = 0, cancelled = 0, completed = 0, sent = 0
  let slowest: Request | undefined
  for (const r of run.requests) {
    if (!r || r.due > now) continue
    sent++
    if (r.end === undefined || r.end > now) {
      if (r.queued && (r.start === undefined || r.start > now)) waiting++
      else {
        running++
        if (r.blockedFrom !== undefined && r.blockedFrom <= now && now - r.blockedTo! <= SAMPLE_GAP) stuck++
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

const NAMES: Record<string, string> = { migration: 'the migration', report: 'the report' }
const name = (who: string) => NAMES[who] ?? `request ${who.slice(1)}`

function behindPhrase(behind: string[], live: boolean): string {
  const [first, ...rest] = behind
  if (!first) return 'something the sample could not name'
  const [waits, holds] = live ? ['is waiting for', 'is still running'] : ['was waiting for', 'had not finished']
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

/** The jam in the lock samples during a request's wait for a connection, the fullest one. */
function jamWhileQueued(run: Run, r: Request, now: number) {
  return run.jams.filter((j) => j.t >= r.due && j.t <= (r.start ?? now)).sort((a, b) => b.stuck - a.stuck)[0]
}

/**
 * How the migration held a request up, if it did: by its lock, or through the pool, whose connections were all
 * with requests behind it. Anything else is not the migration's doing.
 */
export function cause(run: Run, r: Request, now: number): 'lock' | 'pool' | undefined {
  if (r.behind?.includes('migration')) return 'lock'
  if (r.queued && (r.backlog || jamWhileQueued(run, r, now)?.behind.includes('migration'))) return 'pool'
}

/** How a run ended, in the numbers that can be compared. */
export function outcome(run: Run) {
  const c = counts(run, run.now)
  const last = run.migration.at(-1)
  const cancelled = !!last && (last.outcome === 'CANCELLED' || cancelledByUser(run)) && last.outcome !== 'COMPLETED'
  const slowRequests = run.requests.filter((r) => r && latency(r, run.now) > SLOW)
  return {
    ...c,
    slowestTime: c.slowest ? latency(c.slowest, run.now) : 0,
    held: slowRequests.filter((r) => cause(run, r, run.now)).length,
    cancelledMigration: cancelled,
    gaveUp: last?.outcome === 'LOCK_TIMEOUT' && !cancelled,
    /** Requests seen waiting behind the migration, slow or not. */
    touched: run.requests.filter((r) => r && cause(run, r, run.now)).length,
    /** From the first try to the end of the last. */
    took: last?.outcome === 'COMPLETED' ? last.end! - run.migration[0].start : undefined,
  }
}

const slowLine = (slow: number, sent: number) => slow
  ? `${number(slow)} of ${number(sent)} requests took more than half a second`
  : `none of ${number(sent)} requests took more than half a second`

const sentence = (text: string) => `${text[0].toUpperCase()}${text.slice(1)}.`

/** What is happening, in words a person who has never heard of a lock queue can follow. */
export function narrate(run: Run, now: number): Story {
  if (run.phase === 'preparing') return { tone: 'calm', text: run.step ? `${run.step}.` : 'Getting ready.' }
  if (run.phase === 'ended' && now >= run.now) return verdict(run)
  const c = counts(run, now)
  // the log in hand runs a little past `now`, so nothing that begins or ends later may be read
  const report = run.report.filter((a) => a.start <= now).at(-1)
  const migration = run.migration.filter((a) => a.start <= now).at(-1)
  const running = (a?: Attempt) => !!a && a.start <= now && (a.end === undefined || a.end > now)
  const slowest = c.slowest ? latency(c.slowest, now) : 0

  const detail = `At this moment ${number(c.stuck)} are stuck in Postgres and ${number(c.waiting)} are waiting for a connection` +
    (slowest > SLOW ? `; the longest has waited ${duration(slowest)}.` : '.')
  const words = MIGRATIONS[run.settings!.scenario]
  const quiet = running(migration) && !closesRoad(run.settings)
  if (quiet && !(migration!.blockedFrom! <= now)) return { tone: 'calm', text: 'The index is being built without locking anyone out. Traffic carries on.', detail }
  if (running(migration) && migration!.blockedFrom! <= now && migration!.behind!.includes('report') && running(report)) {
    if (!closesRoad(run.settings)) return { tone: 'calm', text: words.safer!.waits!, detail }
    return {
      tone: 'jam',
      text: c.stuck
        ? 'The migration needs the table to itself and is waiting for the report to finish. Every new request lines up behind the migration.'
        : 'The migration needs the table to itself, so it is waiting for the report to finish.',
      detail,
    }
  }
  if (migration?.outcome === 'LOCK_TIMEOUT' && !running(migration)) {
    const next = migrationOver(run, now) ? 'It will not try again, so the change is not made.' : 'It will try again.'
    return { tone: 'calm', text: `The migration stopped waiting after ${run.settings!.lockTimeoutMs} ms so that traffic could pass. ${next}`, detail }
  }
  if (running(migration) && c.stuck && closesRoad(run.settings)) return { tone: 'jam', text: words.holds, detail }
  if (c.waiting > run.settings!.pool) return { tone: 'jam', text: 'The road is open again and the queue is draining.', detail }
  if (running(report) && !migration) return { tone: 'calm', text: 'A report is reading the whole table. Traffic drives past it.', detail }
  if (!running(migration) && migration?.outcome === 'COMPLETED') return { tone: 'calm', text: 'The migration is done. Traffic is flowing.', detail }
  return { tone: 'calm', text: `${run.settings!.rate} requests a second are arriving.`, detail }
}

function verdict(run: Run): Story {
  if (run.status === 'FAILED') return { tone: 'jam', text: 'The run failed.', detail: run.message ?? undefined }
  const o = outcome(run)
  const first = run.migration[0]
  const last = run.migration.at(-1)
  // the lock was granted some time after the last sample that saw it waiting, so this is an upper bound
  const ran = last?.outcome === 'COMPLETED' ? duration(Math.max(last.end! - (last.blockedTo ?? last.start), 1000)) : ''
  const stepped = run.steppedIn.length > 0
  const parts: string[] = []
  let text = sentence(slowLine(o.slow, o.sent))
  if (o.gaveUp) {
    text = `The migration gave up after ${run.migration.length} ${run.migration.length === 1 ? 'try' : 'tries'}, so the change was not made. ${text}`
  } else if (ran && o.held && !stepped) {
    text = `A migration that ran for under ${ran} made ${number(o.held)} of ${number(o.sent)} requests take more than half a second.`
  } else if (ran && !o.slow && run.migration.length > 1) {
    text = `${text} The migration got in on try ${run.migration.length}.`
  }
  parts.push(`The slowest took ${duration(o.slowestTime)}.`)
  if (ran && !closesRoad(run.settings)) {
    parts.push(`The migration took ${duration(last!.end! - first.start)} in all, including its wait for the report.`)
    if (!o.touched) parts.push('No request was seen waiting behind it.')
  } else if (ran) {
    if (last!.blockedFrom !== undefined && run.migration.length === 1) {
      parts.push(`The migration waited ${duration(last!.blockedTo! - last!.start)} for the table first.`)
    }
    if (run.migration.length > 1) parts.push(`It got in ${duration(last!.end! - first.start)} after its first try.`)
    if (!(o.held && !stepped)) parts.push(`It ran for under ${ran}.`)
  }
  if (!o.slow && o.touched) parts.push(`${number(o.touched)} requests waited behind the migration, none for more than half a second.`)
  if (o.held && o.slow > o.held) parts.push(`${number(o.slow - o.held)} more were slow for reasons no lock explains.`)
  if (o.cancelledMigration) parts.push('The migration was cancelled, so the change was not made.')
  const leftover = run.settings!.variant === 'BOTH_SAFER' && MIGRATIONS[run.settings!.scenario].safer!.leftover
  if (leftover && (o.cancelledMigration || o.gaveUp)) parts.push(leftover)
  if (o.failed) parts.push(`${number(o.failed)} requests failed.`)
  if (o.cancelled) parts.push(`${number(o.cancelled)} requests were cancelled.`)
  if (stepped) parts.push(`You stepped in: you ${run.steppedIn.join(', then ')}.`)
  return { tone: o.slow || o.gaveUp ? 'jam' : 'over', text, detail: parts.join(' ') }
}

/** Why two finished runs cannot be set against each other, or undefined if they can. */
export function notComparable(a: Run, b: Run): string | undefined {
  if (a.status !== 'DONE' || b.status !== 'DONE') return 'one of them did not run to the end'
  if (a.steppedIn.length || b.steppedIn.length) return 'you stepped in during one of them'
  if (a.settings!.scenario !== b.settings!.scenario) return 'they ran different migrations'
  const same = a.requests.length === b.requests.length && a.requests.every((r, i) => {
    const other = b.requests[i]
    return r.due === other.due && r.write === other.write && r.row === other.row
  })
  if (!same) return 'they were not sent the same traffic'
}

/** What to call a run when it stands beside another. */
export function title(run: Run, other: Run): string {
  const { variant, scenario } = run.settings!
  const { name, safer } = MIGRATIONS[scenario]
  if (other.settings && other.settings.scenario !== scenario) return name
  if (variant === 'BOTH') return other.settings?.variant === 'BOTH_SAFER' ? safer!.plain : 'Both'
  return variant === 'BOTH_SAFER' ? safer!.title : variant === 'REPORT_ONLY' ? 'Report only' : 'Migration only'
}

/** Two finished runs of the same traffic, one sentence each. */
export function compare(before: Run, after: Run): Story {
  const why = notComparable(before, after)
  if (why) return { tone: 'calm', text: `These two runs cannot be compared: ${why}.` }
  const [a, b] = [outcome(before), outcome(after)]
  const line = (run: Run, o: typeof a, other: Run) =>
    `${title(run, other)}: ${slowLine(o.slow, o.sent)}${o.gaveUp ? ', and the migration gave up' : ''}.`
  return {
    tone: a.gaveUp || b.gaveUp ? 'jam' : 'over',
    text: `${line(before, a, after)} ${line(after, b, before)}`,
    detail: `The same ${number(a.sent)} requests, one run after the other. Slowest: ${duration(a.slowestTime)} and ${duration(b.slowestTime)}.` +
      (a.took && b.took ? ` The migration, start to finish: ${duration(a.took)} and ${duration(b.took)}.` : ''),
  }
}

/** One request, and what was holding it, in plain words. */
export function explain(run: Run, r: Request, now: number): string {
  const live = r.end === undefined || r.end > now
  const what = `Request ${r.id}, ${r.write ? 'updating' : 'reading'} order ${r.row}`
  const total = latency(r, now)
  const parts = [live ? `${what}, has been going for ${duration(total)}.`
    : `${what}, took ${duration(total)}${r.outcome === 'COMPLETED' ? '' : ` and ${r.outcome === 'FAILED' ? 'failed' : 'was cancelled'}`}.`]
  const queued = r.queued ? Math.min(r.start ?? r.end ?? now, now) - r.due : 0
  const waited = queued > 50_000
  if (waited) {
    const jam = jamWhileQueued(run, r, now)
    const pool = run.settings!.pool
    const why = jam && jam.stuck >= pool * 0.8
      ? `, because ${jam.stuck >= pool ? `all ${pool}` : `${jam.stuck} of the ${pool}`} connections were held by requests stuck behind ${behindPhrase(jam.behind, false)}`
      : cause(run, r, now) ? ', behind the queue that built up while the migration held everyone else'
      : '; no lock explains it'
    const share = live && r.start === undefined ? 'All of that has been' : queued > total * 0.9 ? 'Nearly all of that was' : `${duration(queued)} of that was`
    parts.push(`${share} waiting for a free connection${why}.`)
  }
  if (r.blockedFrom !== undefined && r.blockedFrom <= now) {
    const stillStuck = live && now - r.blockedTo! <= SAMPLE_GAP
    parts.push(`${waited ? 'Then it' : 'It'} ${stillStuck ? 'is stuck' : 'was stuck'} in Postgres behind ${behindPhrase(r.behind!, stillStuck)}.`)
  } else if (r.start !== undefined && r.start <= now) {
    const held = Math.min(r.end ?? now, now) - r.start
    if (held > SAMPLE_GAP) parts.push(`It ${live ? 'has spent' : 'spent'} ${duration(held)} on its connection and was never seen waiting for a lock, so no lock explains that time.`)
    else if (held > 40_000) parts.push(`It spent ${duration(held)} on its connection, too short for the lock samples to be sure why.`)
    else if (!waited && !live) parts.push('It was never seen waiting for a lock.')
  }
  if (r.error && !live) parts.push(r.error)
  return parts.join(' ')
}

export function explainMigration(run: Run, now: number): string {
  const last = run.migration.filter((m) => m.start <= now).at(-1)
  if (!last) return 'The migration has not started yet.'
  const tries = run.migration.length > 1 ? ` This was try ${last.attempt}.` : ''
  if (last.end === undefined || last.end > now) {
    return !(last.blockedFrom! <= now) ? `The migration is running.${tries}`
      : `The migration has waited ${duration(now - (closesRoad(run.settings) ? last.start : last.blockedFrom!))} for ${behindPhrase(last.behind!, true)}.${tries}`
  }
  const waited = last.blockedFrom === undefined ? 'It was never seen waiting.'
    : `It waited behind ${behindPhrase(last.behind!, false)}.`
  const ending = { COMPLETED: 'finished', FAILED: 'failed', CANCELLED: 'was cancelled', LOCK_TIMEOUT: 'gave up (lock_timeout)' }[last.outcome!]
  return `The migration ${ending} after ${duration(last.end - last.start)}. ${waited}${tries}`
}
