// The picture of a run, built from its log one event at a time, and the sentences that explain it.

export type Variant = 'REPORT_ONLY' | 'MIGRATION_ONLY' | 'BOTH' | 'BOTH_LOCK_TIMEOUT'
export type Outcome = 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'LOCK_TIMEOUT'

export interface Settings {
  variant: Variant; seed: number; rate: number; pool: number; reportSeconds: number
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
export interface Request extends Span { id: number; write: boolean; row: number; due: number; queued: boolean; lane?: number }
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
  report: Attempt[]
  migration: Attempt[]
  /** For each lock sample that saw requests stuck: how many, and behind what. */
  jams: { t: number; stuck: number; behind: string[] }[]
  steppedIn: string[]
  status?: 'DONE' | 'STOPPED' | 'FAILED'
  message?: string | null
}

export const SLOW = 500_000
const SAMPLE_GAP = 80_000

export function emptyRun(id = 0): Run {
  return {
    id, migrationAtMs: 1500, reportAtMs: 1000, reportSql: '', migrationSql: '', phase: 'preparing', step: '',
    now: 0, requests: [], open: 0, report: [], migration: [], jams: [], steppedIn: [],
  }
}

export function apply(run: Run, e: Event): void {
  if (e.t > run.now && e.type !== 'Due') run.now = e.t
  switch (e.type) {
    case 'RunStarted':
      Object.assign(run, { settings: e.settings, migrationAtMs: e.migrationAtMs, reportAtMs: e.reportAtMs, reportSql: e.reportSql, migrationSql: e.migrationSql })
      break
    case 'Preparing': run.step = e.step; break
    case 'TrafficStarted': run.phase = 'running'; break
    case 'Due': run.requests[e.id - 1] = { id: e.id, write: e.write, row: e.row, due: e.t, queued: run.open++ >= run.settings!.pool }; break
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
  if (stuck) run.jams.push({ t, stuck, behind })
}

/** Where a span's stretch of lock waiting stops being drawn. A wait that ran to within a sample of the end lasted to the end. */
export function blockedUntil(span: Span, now: number): number {
  const end = span.end ?? now
  return end - span.blockedTo! <= SAMPLE_GAP ? end : span.blockedTo!
}

/** From the moment it was due, whether or not it has finished. */
export const latency = (r: Request, now: number) => (r.end ?? now) - r.due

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
        if (r.blockedTo !== undefined && now - r.blockedTo <= SAMPLE_GAP) stuck++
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
export function migrationOver(run: Run): boolean {
  const last = run.migration.at(-1)
  if (!last?.outcome) return false
  if (last.outcome !== 'LOCK_TIMEOUT') return true
  return cancelledByUser(run) || last.attempt > run.settings!.retries
}

/** What is happening, in words a person who has never heard of a lock queue can follow. */
export function narrate(run: Run, now: number): Story {
  if (run.phase === 'preparing') return { tone: 'calm', text: run.step ? `${run.step}.` : 'Getting ready.' }
  const c = counts(run, now)
  const report = run.report.at(-1)
  const migration = run.migration.at(-1)
  const running = (a?: Attempt) => !!a && a.start <= now && (a.end === undefined || a.end > now)
  const slowest = c.slowest ? latency(c.slowest, now) : 0

  if (run.phase === 'ended' && now >= run.now) return verdict(run, c, slowest)

  const detail = `${number(c.stuck)} stuck in Postgres, ${number(c.waiting)} waiting for a connection` +
    (slowest > SLOW ? `, the longest for ${duration(slowest)} so far.` : '.')
  if (running(migration) && migration!.behind?.includes('report') && running(report)) {
    return {
      tone: 'jam',
      text: c.stuck
        ? 'The migration needs the table to itself and is waiting for the report to finish. Every new request lines up behind the migration.'
        : 'The migration needs the table to itself, so it is waiting for the report to finish.',
      detail,
    }
  }
  if (migration?.outcome === 'LOCK_TIMEOUT' && !running(migration)) {
    const next = migrationOver(run) ? 'It will not try again.' : 'It will try again.'
    return { tone: 'calm', text: `The migration stopped waiting after ${run.settings!.lockTimeoutMs} ms so that traffic could pass. ${next}`, detail }
  }
  if (c.waiting > run.settings!.pool) {
    return { tone: 'jam', text: 'The road is open again and the queue is draining.', detail }
  }
  if (running(report) && !migration) return { tone: 'calm', text: 'A report is reading the whole table. Traffic drives past it.', detail }
  if (migration?.outcome === 'COMPLETED') return { tone: 'calm', text: 'The migration is done. Traffic is flowing.', detail }
  return { tone: 'calm', text: `${run.settings!.rate} requests a second are arriving.`, detail }
}

function verdict(run: Run, c: ReturnType<typeof counts>, slowest: number): Story {
  if (run.status === 'FAILED') return { tone: 'jam', text: 'The run failed.', detail: run.message ?? undefined }
  const parts: string[] = []
  const last = run.migration.at(-1)
  if (last?.outcome === 'COMPLETED') {
    // the lock was granted some time after the last sample that saw it waiting, so this is an upper bound
    const held = last.end! - (last.blockedTo ?? last.start)
    const waited = last.blockedFrom === undefined ? '' : `, after waiting ${duration(last.blockedTo! - last.start)} for the table`
    const first = run.migration[0]
    const tries = run.migration.length === 1 ? '' : ` on try ${run.migration.length}, ${duration(last.end! - first.start)} after the first began`
    parts.push(`The migration finished in under ${duration(Math.max(held, 1000))}${waited}${tries}.`)
  } else if (last?.outcome === 'CANCELLED' || (last && cancelledByUser(run))) parts.push('The migration was cancelled, so the column was not added.')
  else if (last?.outcome === 'LOCK_TIMEOUT') parts.push(`The migration gave up after ${run.migration.length} tries, so the column was not added.`)
  if (c.failed) parts.push(`${number(c.failed)} requests failed.`)
  if (c.cancelled) parts.push(`${number(c.cancelled)} requests were cancelled.`)
  if (run.steppedIn.length) parts.push(`You stepped in: you ${run.steppedIn.join(', then ')}.`)
  const text = c.slow
    ? `${number(c.slow)} of ${number(c.sent)} requests took more than half a second. The slowest took ${duration(slowest)}.`
    : `No request took more than half a second. The slowest of ${number(c.sent)} took ${duration(slowest)}.`
  return { tone: c.slow ? 'jam' : 'over', text, detail: parts.join(' ') }
}

/** One request, and what was holding it, in plain words. */
export function explain(run: Run, r: Request, now: number): string {
  const live = r.end === undefined || r.end > now
  const what = `Request ${r.id}, ${r.write ? 'updating' : 'reading'} order ${r.row}`
  const head = live ? `${what}, has been going for ${duration(latency(r, now))}.`
    : `${what}, took ${duration(latency(r, now))}${r.outcome === 'COMPLETED' ? '' : ` and ${r.outcome === 'FAILED' ? 'failed' : 'was cancelled'}`}.`
  const parts = [head]
  const queued = r.queued ? (r.start ?? r.end ?? now) - r.due : 0
  if (queued > 50_000) {
    const stillQueued = live && r.start === undefined
    const jam = run.jams.filter((j) => j.t >= r.due && j.t <= (r.start ?? now)).sort((a, b) => b.stuck - a.stuck)[0]
    const why = jam && jam.stuck >= run.settings!.pool * 0.8
      ? ` because ${jam.stuck} of the ${run.settings!.pool} connections were held by requests stuck behind ${behindPhrase(jam.behind, false)}`
      : jam ? '' : ' (no lock sample shows why)'
    parts.push(`It ${stillQueued ? 'is still waiting' : `waited ${duration(queued)}`} for a free connection${why}.`)
  }
  if (r.blockedFrom !== undefined) {
    const stillStuck = live && now - r.blockedTo! <= SAMPLE_GAP
    parts.push(`${queued > 50_000 ? 'Then it' : 'It'} ${stillStuck ? 'is stuck' : 'was stuck'} in Postgres behind ${behindPhrase(r.behind!, stillStuck)}.`)
  } else if (queued <= 50_000 && !live && latency(r, now) <= SLOW) parts.push('It was never seen waiting for a lock.')
  if (r.error) parts.push(r.error)
  return parts.join(' ')
}

export function explainMigration(run: Run, now: number): string {
  const last = run.migration.at(-1)
  if (!last) return 'The migration has not started yet.'
  const tries = run.migration.length > 1 ? ` This was try ${last.attempt}.` : ''
  if (last.end === undefined) {
    return last.blockedFrom === undefined ? `The migration is running.${tries}`
      : `The migration has waited ${duration(now - last.start)} for ${behindPhrase(last.behind!, true)}.${tries}`
  }
  const waited = last.blockedFrom === undefined ? 'It was never seen waiting.'
    : `It waited behind ${behindPhrase(last.behind!, false)}.`
  const ending = { COMPLETED: 'finished', FAILED: 'failed', CANCELLED: 'was cancelled', LOCK_TIMEOUT: 'gave up (lock_timeout)' }[last.outcome!]
  return `The migration ${ending} after ${duration(last.end - last.start)}. ${waited}${tries}`
}
