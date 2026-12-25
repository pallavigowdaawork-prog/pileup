import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BEHIND, fold, replay, type Event } from './model.ts'
import { nothingToShow } from './address.ts'
import { follow, frame, isRunning, liveSource, playback } from './runs.ts'

let clock = 0
performance.now = () => clock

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
const started: Event[] = [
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
  { type: 'Preparing', t: 1_000_000, step: '' },
]

test('a finished run plays forwards at the speed it happened, and stops at its end', () => {
  const events: Event[] = [...started, { type: 'RunEnded', t: 4_000_000, status: 'DONE', message: null }]
  const source = { final: fold(events), at: replay(events) }
  assert.equal(frame([source]).at, 4_000_000)
  playback.play(4_000_000, 4_000_000)
  assert.equal(frame([source]).at, 0)
  clock += 1_500
  assert.equal(frame([source]).at, 1_500_000)
  clock += 10_000
  assert.equal(frame([source]).at, 4_000_000)
  assert.equal(playback.playing, false)
})

test('a clock started while nothing is loaded yet keeps going', () => {
  const nothing = { final: fold([]), at: replay([]) }
  playback.play(0, Infinity)
  assert.equal(frame([nothing]).at, 0)
  assert.equal(playback.playing, true)
  playback.seek(undefined)
})

test('the live picture stays a margin behind, and a run the server no longer has is not kept running', () => {
  let stream!: { onmessage: (m: { data: string }) => void }
  globalThis.EventSource = class {
    constructor() {
      stream = this as unknown as typeof stream
    }
    close() {}
  } as unknown as typeof EventSource
  const stop = follow(() => {})
  const send = (run: number, events: Event[]) =>
    stream.onmessage({ data: JSON.stringify({ run, from: 0, events }) })
  send(7, started)
  assert.equal(frame([liveSource()]).at, 1_000_000 - BEHIND)
  clock += 50
  assert.equal(frame([liveSource()]).at, 1_000_000 - BEHIND + 50_000)
  send(0, [])
  assert.equal(liveSource().final.gone, true)
  assert.equal(isRunning(liveSource().final), false)
  assert.equal(liveSource().final.requests.length, 0)
  stop()
})

test('an address whose run is gone says so, instead of getting ready for ever', () => {
  assert.match(nothingToShow(1, 'gone', undefined, 0)!.text, /no longer kept/)
  // side by side, while the second run is going, the address holds only the first
  assert.match(nothingToShow(undefined, undefined, 'gone', 0)!.text, /no longer kept/)
  assert.equal(nothingToShow(5, 'gone', undefined, 9), undefined)
  assert.equal(nothingToShow(undefined, undefined, undefined, 0), undefined)
})
