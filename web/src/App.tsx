import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import {
  apply, counts, duration, emptyRun, explain, explainMigration, latency, migrationOver, narrate, SLOW,
  type Event, type Run, type Variant,
} from './model.ts'
import { draw, layout, pick, tickWidth, type Colours, type Pick } from './road.ts'

const SCENARIOS: [Variant, string][] = [
  ['REPORT_ONLY', 'Report only'],
  ['MIGRATION_ONLY', 'Migration only'],
  ['BOTH', 'Both'],
  ['BOTH_LOCK_TIMEOUT', 'Both, with lock_timeout'],
]
/** How far the drawing stays behind the newest event, so a vehicle never grows past its real end. */
const BEHIND = 120_000

/** The run being watched. It lives outside React: thousands of events a second would be too many renders. */
const live = { run: emptyRun(), received: 0 }

function displayTime() {
  const { run, received } = live
  if (run.phase !== 'running') return run.now
  return Math.max(0, Math.min(run.now, run.now - BEHIND + (performance.now() - received) * 1000))
}

const url = () => new URLSearchParams(location.search)

/** Back undoes a choice of scenario or the start of tracing, not every arrow key or keystroke after it. */
function remember(changes: Record<string, string | undefined>, replace = false) {
  const next = url()
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) next.delete(key)
    else next.set(key, value)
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

function readUrl() {
  const q = url()
  // unset means "whatever is on screen"
  const variant = SCENARIOS.find(([v]) => v === q.get('scenario'))?.[0]
  const chosen: Pick | undefined = q.get('trace') === 'migration' ? { kind: 'migration' }
    : q.has('trace') ? { kind: 'request', id: Number(q.get('trace')) } : undefined
  return { variant, chosen, runId: Number(q.get('run') ?? 0), reportSeconds: q.has('report') ? Number(q.get('report')) : undefined,
    lockTimeoutMs: Number(q.get('lock_timeout') ?? 100), retries: Number(q.get('retries') ?? 6) }
}

export default function App() {
  const [, setTick] = useState(0)
  const [view, setView] = useState(readUrl)
  const [hover, setHover] = useState<Pick>()
  const [lost, setLost] = useState(false)
  const [down, setDown] = useState<string>()
  const [refused, setRefused] = useState<string>()

  const change = (key: string, value: string, replace = false) => {
    remember({ [key]: value }, replace)
    setView(readUrl())
  }
  const choose = useCallback((p: Pick | undefined) => {
    const trace = p && (p.kind === 'migration' ? 'migration' : String(p.id))
    if (trace === (url().get('trace') ?? undefined)) return
    remember({ run: p && String(live.run.id), trace }, url().has('trace'))
    setView(readUrl())
  }, [])

  const start = useCallback(async () => {
    const v = readUrl()
    const shown = live.run.settings
    setRefused(undefined)
    choose(undefined)
    try {
      await call('/runs', { variant: v.variant ?? shown?.variant ?? 'BOTH', reportSeconds: v.reportSeconds ?? shown?.reportSeconds, lockTimeoutMs: v.lockTimeoutMs, retries: v.retries })
    } catch (e) {
      setRefused((e as Error).message)
    }
  }, [choose])

  useEffect(() => {
    const events = new EventSource('/api/events')
    events.onmessage = (message) => {
      const batch: { run: number; from: number; events: Event[] } = JSON.parse(message.data)
      if (batch.from === 0) live.run = emptyRun(batch.run)
      batch.events.forEach((e) => apply(live.run, e))
      live.received = performance.now()
    }
    events.onopen = () => setLost(false)
    events.onerror = () => setLost(true)
    const tick = setInterval(() => setTick((n) => n + 1), 200)
    const back = () => setView(readUrl())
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
        if (state.database && !state.hasRun && !state.running) await start()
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

  const run = live.run
  const variant = view.variant ?? run.settings?.variant ?? 'BOTH'
  const now = displayTime()
  const running = run.id !== 0 && run.phase !== 'ended'
  const reportRunning = running && run.report.at(-1)?.end === undefined && run.report.length > 0
  const migrationAlive = running && run.migration.length > 0 && !migrationOver(run)
  const story = narrate(run, now)
  const chosen = view.chosen && view.runId === run.id ? view.chosen : undefined
  const shown = hover ?? chosen
  const request = shown?.kind === 'request' ? run.requests[shown.id - 1] : undefined
  const cancel = (target: string) => call('/runs/current/cancel', { target }).catch((e: Error) => setRefused(e.message))

  return (
    <main>
      <header>
        <h1>pileup</h1>
        <p>A database migration needs a table to itself for a moment. Watch who else has to wait while it does.</p>
      </header>

      {lost ? <Sign tone="jam" text="Lost the server." detail="Start it again and this page reconnects by itself." />
        : down ? <Sign tone="jam" text="Road closed: Postgres is not answering." detail={`Start it with "docker compose up -d db" and this page carries on by itself. ${down}`} />
        : <Sign {...story} />}

      <div className="controls">
        <fieldset>
          <legend>What to send down the road</legend>
          {SCENARIOS.map(([value, label]) => (
            <label key={value}>
              <input type="radio" name="scenario" checked={variant === value} onChange={() => change('scenario', value)} />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <label className="field">Report takes
          <select value={view.reportSeconds ?? run.settings?.reportSeconds ?? 5} onChange={(e) => change('report', e.target.value)}>
            {[3, 5, 8].map((s) => <option key={s} value={s}>{s} s</option>)}
          </select>
        </label>
        {variant === 'BOTH_LOCK_TIMEOUT' && <>
          <label className="field">lock_timeout, ms
            <input type="number" min={10} max={10000} step={10} value={view.lockTimeoutMs} onChange={(e) => change('lock_timeout', e.target.value, true)} />
          </label>
          <label className="field">retries, 1 s apart
            <input type="number" min={0} max={20} value={view.retries} onChange={(e) => change('retries', e.target.value, true)} />
          </label>
        </>}
        <div className="actions">
          {running ? <>
            <button onClick={() => cancel('report')} disabled={!reportRunning}>Cancel the report</button>
            <button onClick={() => cancel('migration')} disabled={!migrationAlive}>Cancel the migration</button>
            <button onClick={() => cancel('run')}>Stop the run</button>
          </> : <button className="go" onClick={start} disabled={lost || !!down}>Start the run</button>}
        </div>
      </div>
      {refused && <p role="alert" className="refused">{refused}</p>}

      <div className="trace">
        <p aria-live={running ? 'off' : 'polite'}>
          {shown?.kind === 'migration' ? explainMigration(run, now)
            : request ? explain(run, request, now)
            : 'Point at a vehicle, the queue or the migration to see what held it. With the road focused, arrow keys step through the slow requests.'}
        </p>
        <button onClick={() => {
          const slowest = counts(run, now).slowest
          if (slowest) choose({ kind: 'request', id: slowest.id })
        }} disabled={!run.requests.length}>Trace the longest wait</button>
      </div>

      {run.settings && (
        <p className="shown">
          On the road now: <strong>{SCENARIOS.find(([v]) => v === run.settings!.variant)![1].toLowerCase()}</strong>,
          {run.settings.variant !== 'MIGRATION_ONLY' && ` report of ${run.settings.reportSeconds} s,`} {run.settings.rate} requests a second.
        </p>
      )}
      <Road chosen={shown} onHover={setHover} onChoose={choose} />

      <Legend run={run} />

      {run.settings && (
        <footer>
          <p>
            {run.settings.rate} requests arrive a second, at times fixed by seed {run.settings.seed}; one in five updates a row.
            {' '}{run.settings.pool} connections. Latency is measured from the moment a request was due. Locks are read every 40 ms.
          </p>
          <pre>{`report     ${run.reportSql}\nmigration  ${run.migrationSql}`}</pre>
        </footer>
      )}
    </main>
  )
}

function Sign({ tone, text, detail }: { tone: string; text: string; detail?: string }) {
  return (
    <div className={`sign ${tone}`} role="status">
      <strong>{text}</strong>
      {detail && <span aria-live="off">{detail}</span>}
    </div>
  )
}

function Road({ chosen, onHover, onChoose }: { chosen?: Pick; onHover: (p?: Pick) => void; onChoose: (p?: Pick) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const held = useRef(chosen)
  held.current = chosen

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
      const l = layout(element.clientWidth, live.run)
      const ratio = devicePixelRatio
      if (element.width !== Math.round(l.width * ratio) || element.height !== Math.round(l.height * ratio)) {
        element.width = Math.round(l.width * ratio)
        element.height = Math.round(l.height * ratio)
        element.style.height = `${l.height}px`
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      draw(context, l, live.run, displayTime(), held.current, colours)
    }
    frame = requestAnimationFrame(paint)
    return () => cancelAnimationFrame(frame)
  }, [])

  const at = (e: PointerEvent) => {
    const box = canvas.current!.getBoundingClientRect()
    return pick(layout(box.width, live.run), live.run, displayTime(), e.clientX - box.left, e.clientY - box.top)
  }

  const step = (e: KeyboardEvent) => {
    if (e.key === 'Escape') return onChoose(undefined)
    const now = displayTime()
    const slow = live.run.requests.filter((r) => r && r.due <= now && latency(r, now) > SLOW)
    const moves: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, PageDown: 100, PageUp: -100, Home: -Infinity, End: Infinity }
    if (!(e.key in moves)) return
    e.preventDefault()
    if (!slow.length) return
    const current = held.current?.kind === 'request' ? slow.findIndex((r) => r.id === (held.current as { id: number }).id) : -1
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

function Legend({ run }: { run: Run }) {
  const width = document.querySelector('canvas')?.clientWidth || 1200
  const tick = (layout(width, run).end / width) * tickWidth(width)
  return (
    <ul className="legend">
      <li><i className="fast" />A request on a connection. Anything shorter than {duration(tick)} is drawn that wide.</li>
      <li><i className="stuck" />Stuck in Postgres, waiting for a lock.</li>
      <li><i className="queued" />Waiting for a free connection.</li>
      <li><i className="barrier" />Barrier half down: the migration is waiting. Right across: it has the table (drawn far wider than the moment it lasts).</li>
      <li><i className="hollow" />Outline only: failed (solid line) or cancelled (dashed).</li>
    </ul>
  )
}
