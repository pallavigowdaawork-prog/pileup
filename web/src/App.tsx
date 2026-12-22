import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import {
  apply, BEHIND, compare, counts, duration, emptyRun, explain, explainMigration, fold, latency, migrationOver,
  narrate, number, outcome, replay, SLOW, title, type Event, type Run, type Settings, type Story, type Variant,
} from './model.ts'
import { draw, layout, pick, tickWidth, worst, type Colours, type Pick } from './road.ts'

const SCENARIOS: [Variant, string][] = [
  ['REPORT_ONLY', 'Report only'],
  ['MIGRATION_ONLY', 'Migration only'],
  ['BOTH', 'Both'],
  ['BOTH_LOCK_TIMEOUT', 'Both, with lock_timeout'],
]
const STEP = 10_000
const named = (v: Variant) => SCENARIOS.find(([value]) => value === v)![1].toLowerCase()

/** A run as something that can be drawn at any moment, from its events alone. */
interface Source { final: Run; at: (t: number) => Run }

function source(events: Event[]): Source {
  return { final: fold(events), at: replay(events) }
}

/** The run being watched. It lives outside React: thousands of events a second would be too many renders. */
function newLive() {
  const events: Event[] = []
  return { run: emptyRun(), events, at: replay(events), received: 0, shown: 0 }
}
let live = newLive()
/** The playback clock. `t` is where it rests; unset means the end. */
const head = { t: undefined as number | undefined, playing: false, since: 0 }

function liveTime() {
  const { run, received } = live
  // a late batch must not turn the clock back
  live.shown = Math.max(live.shown, Math.min(run.now, run.now - BEHIND + (performance.now() - received) * 1000))
  return live.shown
}

const url = () => new URLSearchParams(location.search)

/** Back undoes a choice of scenario or the start of tracing, not every arrow key or keystroke after it. */
function remember(changes: Record<string, string | number | undefined>, replace = false) {
  const next = url()
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) next.delete(key)
    else next.set(key, String(value))
  }
  history[replace ? 'replaceState' : 'pushState'](null, '', `?${next}`)
}

async function call(path: string, body?: object) {
  const response = await fetch(`/api${path}`, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const text = await response.text()
  const json = text ? JSON.parse(text) : undefined
  if (!response.ok) throw new Error(json?.message ?? `The server answered ${response.status}`)
  return json
}

interface Kept { run: number; settings: Settings; status: string; steppedIn: boolean; sent: number; slow: number }

function readUrl() {
  const q = url()
  const id = (key: string) => (q.has(key) ? Number(q.get(key)) : undefined)
  // unset means "whatever is on screen"
  const variant = SCENARIOS.find(([v]) => v === q.get('scenario'))?.[0]
  const chosen: Pick | undefined = q.get('trace') === 'migration' ? { kind: 'migration' }
    : q.has('trace') ? { kind: 'request', id: Number(q.get('trace')) } : undefined
  return { variant, chosen, on: id('on'), shown: id('run'), before: id('compare'), t: id('t'),
    reportSeconds: id('report'), lockTimeoutMs: id('lock_timeout') ?? 100, retries: id('retries') ?? 6 }
}

/** A finished run fetched from the server, or 'gone' if it is no longer kept. */
function useRecorded(id: number | undefined) {
  const [held, setHeld] = useState<{ id: number; source: Source | 'gone' }>()
  useEffect(() => {
    if (id === undefined) return
    let stale = false
    call(`/runs/${id}/log`)
      .then((events: Event[]) => !stale && setHeld({ id, source: source(events) }))
      .catch(() => !stale && setHeld({ id, source: 'gone' }))
    return () => { stale = true }
  }, [id])
  return held && held.id === id ? held.source : undefined
}

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches)
  useEffect(() => {
    const media = matchMedia(query)
    const change = () => setMatches(media.matches)
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [query])
  return matches
}

export default function App() {
  const [, setTick] = useState(0)
  const [view, setView] = useState(readUrl)
  const [hover, setHover] = useState<{ on: number; pick: Pick }>()
  const [lost, setLost] = useState(false)
  const [down, setDown] = useState<string>()
  const [refused, setRefused] = useState<string>()
  const [kept, setKept] = useState<Kept[]>([])
  const narrow = useMedia('(max-width: 600px)')

  const change = (changes: Record<string, string | number | undefined>, replace = false) => {
    remember(changes, replace)
    setView(readUrl())
  }
  const run = live.run
  const running = run.id !== 0 && run.phase !== 'ended'

  const fetched = useRecorded(!running && view.shown !== run.id ? view.shown : undefined)
  const main: Source = fetched && fetched !== 'gone' ? fetched : { final: run, at: live.at }
  const earlier = useRecorded(view.before !== main.final.id ? view.before : undefined)
  const before = earlier === 'gone' ? undefined : earlier
  const panels = before ? [before, main] : [main]
  const finished = !running
  // whole steps of the slider, so that its far end is the end
  const end = Math.ceil(Math.max(...panels.map((p) => p.final.now)) / STEP) * STEP

  /** The one clock every road on screen is drawn at. */
  const clock = () => {
    if (running) return run.phase === 'preparing' ? (before?.final.now ?? 0) : liveTime()
    if (!head.playing) return Math.min(head.t ?? end, end)
    const t = (head.t ?? 0) + (performance.now() - head.since) * 1000
    if (t < end) return t
    Object.assign(head, { playing: false, t: undefined })
    return end
  }
  const moment = (p: Source, t: number) => {
    const isLive = p.final === live.run && running
    const now = isLive ? t : Math.min(t, p.final.now)
    return { run: isLive ? live.run : p.at(now), now, over: !isLive && now >= p.final.now }
  }

  const start = useCallback(async (again?: Settings) => {
    const v = readUrl()
    const shown = live.run.settings
    setRefused(undefined)
    Object.assign(head, { playing: false, t: undefined })
    // a second run keeps the first beside it, and is sent exactly what the first was sent
    remember({ compare: again ? v.shown : undefined, run: undefined, t: undefined, trace: undefined, on: undefined,
      ...(again && { scenario: 'BOTH_LOCK_TIMEOUT', report: again.reportSeconds }) })
    setView(readUrl())
    try {
      await call('/runs', {
        ...(again ?? { reportSeconds: v.reportSeconds ?? shown?.reportSeconds }),
        variant: again ? 'BOTH_LOCK_TIMEOUT' : v.variant ?? shown?.variant ?? 'BOTH',
        lockTimeoutMs: v.lockTimeoutMs, retries: v.retries,
      })
    } catch (e) {
      setRefused((e as Error).message)
    }
  }, [])

  useEffect(() => {
    const events = new EventSource('/api/events')
    events.onmessage = (message) => {
      const batch: { run: number; from: number; events: Event[] } = JSON.parse(message.data)
      if (batch.from === 0) live = newLive()
      for (const e of batch.events) {
        live.events.push(e)
        apply(live.run, e)
      }
      live.received = performance.now()
    }
    events.onopen = () => setLost(false)
    events.onerror = () => setLost(true)
    const tick = setInterval(() => setTick((n) => n + 1), 200)
    const back = () => {
      const v = readUrl()
      Object.assign(head, { playing: false, t: v.t === undefined ? undefined : v.t * 1000 })
      setView(v)
    }
    back()
    addEventListener('popstate', back)
    return () => {
      events.close()
      clearInterval(tick)
      removeEventListener('popstate', back)
    }
  }, [])

  // ask about the database until it answers; then, if nothing has ever run, show a run rather than an empty road
  useEffect(() => {
    if (lost) return
    let timer: ReturnType<typeof setTimeout>
    let gone = false
    const ask = async () => {
      try {
        const state: { database: boolean; problem: string | null; hasRun: boolean; running: boolean } = await call('/state')
        if (gone) return
        setDown(state.problem ?? undefined)
        // an address that names a run is asking for that one, so nothing is started over it
        const named = url().has('run') || url().has('compare')
        if (state.database && !state.hasRun && !state.running && !named) await start()
      } catch {
        // the event stream reports a lost server
      }
      if (!gone) timer = setTimeout(ask, 3000)
    }
    ask()
    return () => {
      gone = true
      clearTimeout(timer)
    }
  }, [lost, start])

  // once a run is over, its number goes in the address and it joins the list of runs to compare with
  const ended = run.phase === 'ended' ? run.id : 0
  useEffect(() => {
    if (!ended) return
    if (!url().has('run')) {
      remember({ run: ended }, true)
      setView(readUrl())
    }
    call('/runs').then(setKept).catch(() => setKept([]))
  }, [ended])

  const at = clock()
  const moments = panels.map((p) => moment(p, at))
  const shownRun = main.final
  const variant = view.variant ?? shownRun.settings?.variant ?? 'BOTH'
  const migrationAlive = running && run.migration.length > 0 && !migrationOver(run)
  const reportRunning = running && run.report.length > 0 && run.report.at(-1)!.end === undefined
  const current = moments.at(-1)!
  const story: Story = before && finished ? compare(before.final, shownRun) : narrate(current.run, current.now)
  const canAgain = finished && shownRun.settings?.variant === 'BOTH' && shownRun.status === 'DONE' && !shownRun.steppedIn.length
  const cancel = (target: string) => call('/runs/current/cancel', { target }).catch((e: Error) => setRefused(e.message))

  const traced = hover ?? (view.chosen && view.on !== undefined ? { on: view.on, pick: view.chosen } : undefined)
  const panel = moments.find((m) => m.run.id === traced?.on)
  const request = traced?.pick.kind === 'request' ? panel?.run.requests[traced.pick.id - 1] : undefined
  const choose = (on: number, p: Pick | undefined) => {
    const trace = p && (p.kind === 'migration' ? 'migration' : String(p.id))
    if (trace === (url().get('trace') ?? undefined) && (!p || on === view.on)) return
    change({ trace, on: p && on }, url().has('trace'))
  }
  const traceSlowest = () => {
    // the longest of any road on screen
    const found = moments.flatMap((m) => {
      const r = counts(m.run, m.now).slowest
      return r ? [{ on: m.run.id, id: r.id, took: latency(r, Math.min(r.end ?? m.now, m.now)) }] : []
    }).sort((a, b) => b.took - a.took)[0]
    if (found) choose(found.on, { kind: 'request', id: found.id })
  }

  const seek = (t: number) => {
    Object.assign(head, { playing: false, t: t >= end ? undefined : t })
    setTick((n) => n + 1)
  }
  const rest = () => change({ t: head.t === undefined ? undefined : Math.round(head.t / 1000) }, true)
  const play = () => {
    if (head.playing) {
      seek(clock())
      return rest()
    }
    Object.assign(head, { playing: true, since: performance.now(), t: clock() >= end ? 0 : clock() })
    // the address says where the clock rests, and it is not resting
    change({ t: undefined }, true)
    setTick((n) => n + 1)
  }

  const sign = lost ? <Sign tone="jam" text="Lost the server." detail="Start it again and this page reconnects by itself." />
    : down ? <Sign tone="jam" text="Road closed: Postgres is not answering." detail={`Start it with "docker compose up -d db" and this page carries on by itself. ${down}`} />
    : <Sign {...story} />

  const settings = (
    <div className="controls">
      <fieldset>
        <legend>What to send down the road</legend>
        {SCENARIOS.map(([value, label]) => (
          <label key={value}>
            <input type="radio" name="scenario" checked={variant === value} onChange={() => change({ scenario: value })} />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      <label className="field">Report takes
        <select value={view.reportSeconds ?? shownRun.settings?.reportSeconds ?? 5} onChange={(e) => change({ report: e.target.value })}>
          {[3, 5, 8].map((s) => <option key={s} value={s}>{s} s</option>)}
        </select>
      </label>
      {variant === 'BOTH_LOCK_TIMEOUT' && <>
        <label className="field">lock_timeout, ms
          <input type="number" min={10} max={10000} step={10} value={view.lockTimeoutMs} onChange={(e) => change({ lock_timeout: e.target.value }, true)} />
        </label>
        <label className="field">retries, 1 s apart
          <input type="number" min={0} max={20} value={view.retries} onChange={(e) => change({ retries: e.target.value }, true)} />
        </label>
      </>}
      {finished && kept.length > 1 && (
        <label className="field">Show beside it
          <select value={before ? before.final.id : ''} onChange={(e) => change({ compare: e.target.value || undefined, t: undefined })}>
            <option value="">no other run</option>
            {kept.filter((k) => k.run !== shownRun.id).reverse().map((k) => (
              <option key={k.run} value={k.run}>{new Date(k.run).toLocaleTimeString()} {named(k.settings.variant)}, {k.settings.reportSeconds} s</option>
            ))}
          </select>
        </label>
      )}
    </div>
  )

  const actions = (
    <div className="actions">
      {running ? <>
        <button onClick={() => cancel('report')} disabled={!reportRunning}>Cancel the report</button>
        <button onClick={() => cancel('migration')} disabled={!migrationAlive}>Cancel the migration</button>
        <button onClick={() => cancel('run')}>Stop the run</button>
      </> : <>
        <button className={canAgain ? '' : 'go'} onClick={() => start()} disabled={lost || !!down}>Start the run</button>
        {canAgain && <button className="go" onClick={() => start(shownRun.settings)} disabled={lost || !!down}>Run it again with lock_timeout</button>}
      </>}
    </div>
  )

  const trace = (
    <div className="trace">
      <p aria-live={running || head.playing ? 'off' : 'polite'}>
        {panel && traced?.pick.kind === 'migration' ? explainMigration(panel.run, panel.now)
          : panel && request && request.due <= panel.now ? explain(panel.run, request, panel.now)
          : 'Point at anything slow to see what held it.'}
      </p>
      <button onClick={traceSlowest} disabled={!current.run.requests.length}>Trace the longest wait</button>
    </div>
  )

  const time = moments.length ? at : 0
  const playback = (
    <div className="playback">
      <button onClick={play} disabled={!finished || !end}>{head.playing ? 'Pause' : 'Play'}</button>
      <input
        type="range" min={0} max={end || 1} step={STEP} value={time} disabled={!finished || !end}
        aria-label="Moment of the run" aria-valuetext={`${(time / 1e6).toFixed(2)} seconds`}
        onChange={(e) => seek(Number(e.target.value))} onPointerUp={rest} onKeyUp={rest}
      />
      <output>{(time / 1e6).toFixed(2)} s</output>
    </div>
  )

  const stage = (
    <div className="stage">
      {playback}
      {!running && view.shown !== undefined && fetched === 'gone' && (
        <p role="alert" className="refused">
          The run this address names is no longer kept{run.id ? ', so the latest one is shown' : ''}.
        </p>
      )}
      {view.before !== undefined && earlier === 'gone' && (
        <p role="alert" className="refused">The run you were comparing with is no longer kept, so only this one is shown.</p>
      )}
      <div className={before ? 'roads two' : 'roads'}>
        {panels.map((p, i) => {
          const m = moments[i]
          return (
            <section key={p === before ? 'before' : 'main'}>
              <Heading p={p} other={panels[1 - i]} moment={m} running={running && p === main} at={at} end={end} kept={kept} />
              <Road
                view={() => {
                  const t = clock()
                  const now = moment(p, t)
                  const until = Math.max(...panels.map((q) => q.final.now))
                  return { ...now, until, compact: !!before, most: Math.max(...panels.map((q) => {
                    const other = moment(q, t)
                    // a finished run sets the scale from the start, so the queue beside it does not rescale
                    return q.final === live.run && running ? worst(other.run, other.now) : worst(q.final, q.final.now)
                  })) }
                }}
                chosen={traced?.on === m.run.id ? traced.pick : undefined}
                onHover={(pk) => setHover(pk && { on: m.run.id, pick: pk })}
                onChoose={(pk) => choose(m.run.id, pk)}
              />
            </section>
          )
        })}
      </div>
    </div>
  )

  return (
    <main>
      <header>
        <h1>pileup</h1>
        <p>A database migration needs a table to itself for a moment. Watch who else has to wait while it does.</p>
      </header>
      {sign}
      {refused && <p role="alert" className="refused">{refused}</p>}
      {/* the buttons come before the settings, so that choosing lock_timeout cannot move them */}
      {narrow ? <>{stage}{actions}{trace}{settings}</> : <><div className="bar">{actions}{trace}</div>{settings}{stage}</>}
      <Legend run={shownRun} compact={!!before} />
      {shownRun.settings && (
        <footer>
          <p>
            {shownRun.settings.rate} requests arrive a second, at times fixed by seed {shownRun.settings.seed}; one in five updates a row.
            {' '}{shownRun.settings.pool} connections. Latency is measured from the moment a request was due. Locks are read every 40 ms.
          </p>
          <pre>{`report     ${shownRun.reportSql}\nmigration  ${shownRun.migrationSql}`}</pre>
        </footer>
      )}
    </main>
  )
}

function Sign({ tone, text, detail }: Story) {
  return (
    <div className={`sign ${tone}`} role="status">
      <strong>{text}</strong>
      {detail && <span aria-live="off">{detail}</span>}
    </div>
  )
}

/** Says which run a road is, and for two side by side, how each came out. */
function Heading({ p, other, moment, running, at, end, kept }: {
  p: Source; other?: Source; moment: { run: Run; now: number; over: boolean }; running: boolean; at: number; end: number; kept: Kept[]
}): ReactNode {
  const s = p.final.settings
  if (!s) return null
  const report = s.variant === 'MIGRATION_ONLY' ? ''
    : ` The report is slowed on purpose: it reads the table, then sleeps for ${s.reportSeconds} s (pg_sleep).`
  if (!other) {
    const tense = running ? 'On the road now' : at < end ? 'Replaying' : 'Last run'
    return <p className="shown">{tense}: <strong>{named(s.variant)}</strong>, {s.rate} requests a second.{report}</p>
  }
  // the same settings run more than once: say how far the results spread
  const same = kept.filter((k) => !k.steppedIn && k.status === 'DONE' && sameSettings(k.settings, s))
  const slow = same.map((k) => k.slow)
  const [low, high] = [Math.min(...slow), Math.max(...slow)]
  const spread = same.length < 2 || running ? ''
    : ` ${same.length} runs with these settings: ${low === high ? `${number(low)} each time` : `${number(low)} to ${number(high)}`} over half a second.`
  const waiting = !running && at < end ? counts(moment.run, moment.now) : undefined
  // part way through, the line also says what is happening, and the slowest time gives up its place
  const result = running ? outcomeSoFar(moment) : resultLine(p.final, !waiting)
  return (
    <p className="shown">
      <strong>{title(p.final, other.final)}</strong>{running ? ', running now' : ''}: {result}{spread}
      {waiting && ` Now ${number(waiting.stuck)} stuck, ${number(waiting.waiting)} waiting.`}
    </p>
  )
}

function resultLine(run: Run, withSlowest: boolean) {
  const o = outcome(run)
  return `${number(o.slow)} of ${number(o.sent)} over half a second${withSlowest ? `, slowest ${duration(o.slowestTime)}` : ''}.`
}

function outcomeSoFar({ run, now }: { run: Run; now: number }) {
  const c = counts(run, now)
  return c.sent ? `${number(c.slow)} of ${number(c.sent)} over half a second so far.` : 'about to start.'
}

const sameSettings = (a: Settings, b: Settings) =>
  (['variant', 'seed', 'rate', 'pool', 'reportSeconds', 'lockTimeoutMs', 'retries', 'sampling'] as const).every((k) => a[k] === b[k])

interface View { run: Run; now: number; over: boolean; until: number; most: number; compact: boolean }

function Road({ view, chosen, onHover, onChoose }: {
  view: () => View; chosen?: Pick; onHover: (p?: Pick) => void; onChoose: (p?: Pick) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const held = useRef({ view, chosen })
  held.current = { view, chosen }

  useEffect(() => {
    const element = canvas.current!
    const context = element.getContext('2d')!
    const still = matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0
    let painted = 0
    const paint = (time: number) => {
      frame = requestAnimationFrame(paint)
      // without motion the picture still has to follow the run, just in steps
      if (still.matches && time - painted < 500) return
      painted = time
      const css = getComputedStyle(element)
      const colour = (name: string) => css.getPropertyValue(name).trim()
      const colours: Colours = {
        asphalt: colour('--asphalt'), paint: colour('--paint'), amber: colour('--amber'),
        dark: colour('--hazard-dark'), ink: colour('--ink'), faint: colour('--faint'),
      }
      const v = held.current.view()
      const l = layout(element.clientWidth, v.run, v.until, v.compact)
      const ratio = devicePixelRatio
      if (element.width !== Math.round(l.width * ratio) || element.height !== Math.round(l.height * ratio)) {
        element.width = Math.round(l.width * ratio)
        element.height = Math.round(l.height * ratio)
        element.style.height = `${l.height}px`
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      draw(context, l, v.run, v.now, v.over, v.most, held.current.chosen, colours)
    }
    frame = requestAnimationFrame(paint)
    return () => cancelAnimationFrame(frame)
  }, [])

  const at = (e: PointerEvent) => {
    const box = canvas.current!.getBoundingClientRect()
    const v = view()
    return pick(layout(box.width, v.run, v.until, v.compact), v.run, v.now, e.clientX - box.left, e.clientY - box.top)
  }

  const step = (e: KeyboardEvent) => {
    if (e.key === 'Escape') return onChoose(undefined)
    const { run, now } = view()
    const slow = run.requests.filter((r) => r && r.due <= now && latency(r, Math.min(r.end ?? now, now)) > SLOW)
    const moves: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, PageDown: 100, PageUp: -100, Home: -Infinity, End: Infinity }
    if (!(e.key in moves)) return
    e.preventDefault()
    if (!slow.length) return
    const chosenNow = held.current.chosen
    const current = chosenNow?.kind === 'request' ? slow.findIndex((r) => r.id === chosenNow.id) : -1
    const next = Math.min(slow.length - 1, Math.max(0, current < 0 && Number.isFinite(moves[e.key]) ? 0 : current + moves[e.key]))
    onChoose({ kind: 'request', id: slow[next].id })
  }

  return (
    <canvas
      ref={canvas} tabIndex={0} onKeyDown={step} role="application"
      aria-label={`Timeline of the run. Arrow keys step through requests that took more than ${duration(SLOW)}, Escape clears.`}
      onPointerMove={(e) => e.pointerType === 'mouse' && onHover(at(e))}
      onPointerLeave={() => onHover(undefined)}
      onClick={(e) => onChoose(at(e as unknown as PointerEvent))}
    />
  )
}

function Legend({ run, compact }: { run: Run; compact: boolean }) {
  const width = document.querySelector('canvas')?.clientWidth || 1200
  const tick = (layout(width, run, 0, compact).end / width) * tickWidth(width)
  return (
    <ul className="legend">
      <li><i className="fast" />A request on a connection. Anything shorter than {duration(tick)} is drawn that wide.</li>
      <li><i className="stuck" />Stuck in Postgres, waiting for a lock.</li>
      <li><i className="queued" />Waiting for a free connection.</li>
      <li><i className="barrier" />Barrier half down: the migration is waiting. Right across: it has the table (drawn far wider than the moment it lasts).</li>
      <li><i className="hollow" />Outline only: failed (solid line) or cancelled (dashed).</li>
      <li>With a road focused, the arrow keys step through the slow requests.</li>
    </ul>
  )
}
