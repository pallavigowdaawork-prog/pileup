// Where a run comes from, and what moment of it is drawn. A run is either the live one, followed over the event
// stream, or a kept log fetched from the server. One clock serves every road on screen.
import { useEffect, useState } from 'react'
import { apply, BEHIND, emptyRun, fold, replay, type Event, type Run } from './model.ts'

/** A run that can be drawn at any moment, from its events alone. */
export interface Source { final: Run; at: (t: number) => Run }
export interface Moment { run: Run; now: number; over: boolean }

export async function call(path: string, body?: object) {
  const response = await fetch(`/api${path}`, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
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
export const isRunning = (run: Run) => run.id !== 0 && run.phase !== 'ended'

/** Follows the server's current run until the returned function is called. */
export function follow(lost: (yes: boolean) => void): () => void {
  const stream = new EventSource('/api/events')
  stream.onmessage = (message) => {
    const batch: { run: number; from: number; events: Event[] } = JSON.parse(message.data)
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

/** A finished run fetched from the server, or 'gone' if it is no longer kept. */
export function useRecorded(id: number | undefined) {
  const [held, setHeld] = useState<{ id: number; source: Source | 'gone' }>()
  useEffect(() => {
    if (id === undefined) return
    let stale = false
    call(`/runs/${id}/log`)
      .then((events: Event[]) => !stale && setHeld({ id, source: { final: fold(events), at: replay(events) } }))
      .catch(() => !stale && setHeld({ id, source: 'gone' }))
    return () => { stale = true }
  }, [id])
  return held && held.id === id ? held.source : undefined
}

/** The slider's step, in microseconds. */
export const STEP = 10_000

/** Where the playback clock rests (unset means the end), and since when it has been playing. */
const head = { t: undefined as number | undefined, playing: false, since: 0 }

export const playback = {
  get playing() { return head.playing },
  get rest() { return head.t },
  seek(t: number | undefined) {
    Object.assign(head, { playing: false, t })
  },
  /** From where the clock rests, or from the start if that is the end. */
  play(from: number, end: number) {
    Object.assign(head, { playing: true, since: performance.now(), t: from >= end ? 0 : from })
  },
}

function liveTime() {
  const { run, received } = live
  // a late batch must not turn the clock back
  live.shown = Math.max(live.shown, Math.min(run.now, run.now - BEHIND + (performance.now() - received) * 1000))
  return live.shown
}

function recordedTime(end: number) {
  if (!head.playing) return Math.min(head.t ?? end, end)
  const t = (head.t ?? 0) + (performance.now() - head.since) * 1000
  if (t < end) return t
  Object.assign(head, { playing: false, t: undefined })
  return end
}

/** The moment to draw now, for each road on screen. The run being watched is last, after any it is compared with. */
export function frame(sources: Source[]): { at: number; end: number; moments: Moment[] } {
  const running = isRunning(live.run)
  // whole steps of the slider, so that its far end is the end
  const end = Math.ceil(Math.max(...sources.map((s) => s.final.now)) / STEP) * STEP
  const at = !running ? recordedTime(end) : live.run.phase !== 'preparing' ? liveTime()
    // while the database is restored, the finished run beside the new one stays whole
    : sources.length > 1 ? sources[0].final.now : 0
  const moments = sources.map((s) => {
    if (running && s.final === live.run) return { run: live.run, now: at, over: false }
    const now = Math.min(at, s.final.now)
    return { run: s.at(now), now, over: now >= s.final.now }
  })
  return { at, end, moments }
}
