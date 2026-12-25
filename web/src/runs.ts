// Where a run comes from, and what moment of it is drawn. A run is either the live one, followed over the event
// stream, or a kept log fetched from the server. One clock serves every road on screen.
import { useEffect, useState } from 'react'
import {
  apply,
  BEHIND,
  counts,
  emptyRun,
  fold,
  replay,
  type Event,
  type Run,
  type Settings,
} from './model.ts'
import { RECORDED } from './recorded.ts'

/** A run that can be drawn at any moment, from its events alone. */
export interface Source {
  final: Run
  at: (t: number) => Run
}
export interface Moment {
  run: Run
  now: number
  over: boolean
}

export async function call(path: string, body?: object) {
  // the page of recorded runs has files where the app has its API: `/runs` and `/runs/N/log`
  const address = RECORDED
    ? `${import.meta.env.BASE_URL}${path === '/runs' ? 'index' : path.split('/')[2]}.json`
    : `/api${path}`
  const response = await fetch(
    address,
    body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  )
  const text = await response.text()
  const json = text ? JSON.parse(text) : undefined
  if (!response.ok) throw new Error(json?.message ?? `The server answered ${response.status}`)
  return json
}

// The live run is kept outside React: thousands of events a second would be too many renders.
function newLive() {
  const events: Event[] = []
  return { run: emptyRun(), events, at: replay(events), received: 0, shown: 0 }
}
let live = newLive()
export const liveSource = (): Source => ({ final: live.run, at: live.at })
export const isRunning = (run: Run) => run.id !== 0 && run.phase !== 'ended' && !run.gone
/** Seconds since anything last arrived. */
export const quietFor = () => (performance.now() - live.received) / 1000

/** Follows the server's current run until the returned function is called. */
export function follow(lost: (yes: boolean) => void): () => void {
  const stream = new EventSource('/api/events')
  stream.onmessage = (message) => {
    const batch: { run: number; from: number; events: Event[] } = JSON.parse(message.data)
    // no run at all: the server has restarted, and the one being followed will never end
    if (batch.run === 0) {
      if (isRunning(live.run)) live.run.gone = true
      return
    }
    if (batch.from === 0) live = newLive()
    for (const e of batch.events) {
      live.events.push(e)
      apply(live.run, e)
    }
    live.received = performance.now()
  }
  stream.onopen = () => lost(false)
  stream.onerror = () => lost(true)
  return () => stream.close()
}

const recordings = new Map<number, Promise<Source>>()

/** A recorded run, fetched once; a failed fetch is forgotten, so that it can be tried again. */
export function recording(id: number): Promise<Source> {
  let source = recordings.get(id)
  if (!source) {
    source = call(`/runs/${id}/log`).then((events: Event[]) => ({ final: fold(events), at: replay(events) }))
    source.catch(() => recordings.delete(id))
    recordings.set(id, source)
  }
  return source
}

/** A finished run fetched from the server, or 'gone' if it is no longer kept. */
export function useRecorded(id: number | undefined) {
  const [held, setHeld] = useState<{ id: number; source: Source | 'gone' }>()
  useEffect(() => {
    if (id === undefined) return
    let stale = false
    call(`/runs/${id}/log`)
      // a log still being written is left to the event stream: kept here, it would go stale
      .then(
        (events: Event[]) =>
          !stale &&
          events.at(-1)?.type === 'RunEnded' &&
          setHeld({ id, source: { final: fold(events), at: replay(events) } }),
      )
      .catch(() => !stale && setHeld({ id, source: 'gone' }))
    return () => {
      stale = true
    }
  }, [id])
  return held && held.id === id ? held.source : undefined
}

export interface Kept {
  run: number
  settings: Settings
  status: string
  steppedIn: boolean
  slow: number
}
const slowCounts = new Map<number, number>()

/** The finished runs the server still has, each with its slow count, which only the model works out. */
export function keptRuns(): Promise<Kept[]> {
  return call('/runs').then((runs: Omit<Kept, 'slow'>[]) =>
    Promise.all(
      runs.map(async (k) => {
        if (!slowCounts.has(k.run))
          slowCounts.set(k.run, counts(fold(await call(`/runs/${k.run}/log`)), Infinity).slow)
        return { ...k, slow: slowCounts.get(k.run)! }
      }),
    ),
  )
}

/** The slider's step, in microseconds. */
export const STEP = 10_000

/** The playback clock: where it rests (unset means the end), and since when it has been playing. */
export const playback = {
  t: undefined as number | undefined,
  playing: false,
  since: 0,
  seek(t: number | undefined) {
    Object.assign(playback, { playing: false, t })
  },
  /** From where the clock rests, or from the start if that is the end. */
  play(from: number, end: number) {
    Object.assign(playback, { playing: true, since: performance.now(), t: from >= end ? 0 : from })
  },
}

function liveTime() {
  const { run, received } = live
  // a late batch must not turn the clock back
  live.shown = Math.max(
    live.shown,
    Math.min(run.now, run.now - BEHIND + (performance.now() - received) * 1000),
  )
  return live.shown
}

function recordedTime(end: number) {
  // nothing is loaded yet: a clock that has just been started must not be taken to have run out
  if (!end) return 0
  if (!playback.playing) return Math.min(playback.t ?? end, end)
  const t = (playback.t ?? 0) + (performance.now() - playback.since) * 1000
  if (t < end) return t
  playback.seek(undefined)
  return end
}

/** The moment to draw now, for each road on screen. The run being watched is last, after any it is compared with. */
export function frame(sources: Source[]): { at: number; end: number; moments: Moment[] } {
  const running = isRunning(live.run)
  // whole steps of the slider, so that its far end is the end
  const end = Math.ceil(Math.max(...sources.map((s) => s.final.now)) / STEP) * STEP
  const at = !running
    ? recordedTime(end)
    : live.run.phase !== 'preparing'
      ? liveTime()
      : // while the database is restored, the finished run beside the new one stays whole
        sources.length > 1
        ? sources[0].final.now
        : 0
  const moments = sources.map((s) => {
    if (running && s.final === live.run) return { run: live.run, now: at, over: false }
    const now = Math.min(at, s.final.now)
    return { run: s.at(now), now, over: now >= s.final.now }
  })
  return { at, end, moments }
}
