import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import {
  compare,
  counts,
  duration,
  explain,
  explainMigration,
  latency,
  migrationOver,
  MIGRATIONS,
  narrate,
  number,
  outcome,
  retrying,
  settingsNote,
  SLOW,
  title,
  type Run,
  type Scenario,
  type Settings,
  type Story,
  type Variant,
} from './model.ts'
import { draw, layout, pick, tickWidth, worst, type Colours, type Pick } from './road.ts'
import { readUrl, remember, url, type Changes } from './address.ts'
import {
  call,
  follow,
  frame,
  isRunning,
  keptRuns,
  liveSource,
  playback as player,
  quietFor,
  STEP,
  useRecorded,
  type Kept,
  type Moment,
  type Source,
} from './runs.ts'

const SENDS: [Variant, string][] = [
  ['REPORT_ONLY', 'Report only'],
  ['MIGRATION_ONLY', 'Migration only'],
  ['BOTH', 'Both'],
]
const sendName = (v: Variant, s: Scenario) =>
  v === 'BOTH_SAFER'
    ? `both, ${MIGRATIONS[s].safer!.how}`
    : SENDS.find(([value]) => value === v)![1].toLowerCase()

/** What is selected: the address first, then what is on screen. */
function selected(
  view: ReturnType<typeof readUrl>,
  shown?: Settings,
): { scenario: Scenario; variant: Variant } {
  const scenario = view.scenario ?? shown?.scenario ?? 'ADD_COLUMN'
  const wanted = view.variant ?? shown?.variant ?? 'BOTH'
  return { scenario, variant: wanted === 'BOTH_SAFER' && !MIGRATIONS[scenario].safer ? 'BOTH' : wanted }
}

export default function App() {
  const [, setTick] = useState(0)
  const [view, setView] = useState(readUrl)
  const [hover, setHover] = useState<{ on: number; pick: Pick }>()
  const [lost, setLost] = useState(false)
  const [down, setDown] = useState<string>()
  const [refused, setRefused] = useState<string>()
  const [kept, setKept] = useState<Kept[]>([])
  const change = (changes: Changes, replace = false) => {
    remember(changes, replace)
    setView(readUrl())
  }
  const live = liveSource()
  const run = live.final
  const running = isRunning(run)
  const fetched = useRecorded(!running && view.shown !== run.id ? view.shown : undefined)
  const main: Source = fetched && fetched !== 'gone' ? fetched : live
  const earlier = useRecorded(view.before !== main.final.id ? view.before : undefined)
  const before = earlier === 'gone' ? undefined : earlier
  const panels = before ? [before, main] : [main]
  const finished = !running
  const start = useCallback(async (again?: Settings) => {
    const v = readUrl()
    const shown = liveSource().final.settings
    setRefused(undefined)
    player.seek(undefined)
    // a second run keeps the first beside it, and is sent exactly what the first was sent
    remember({
      compare: again ? v.shown : undefined,
      run: undefined,
      t: undefined,
      trace: undefined,
      on: undefined,
      ...(again && { migration: again.scenario, send: 'BOTH_SAFER', report: again.reportSeconds }),
    })
    setView(readUrl())
    const settings = again
      ? { ...again, variant: 'BOTH_SAFER' }
      : { reportSeconds: v.reportSeconds ?? shown?.reportSeconds, ...selected(v, shown) }
    await call('/runs', { ...settings, lockTimeoutMs: v.lockTimeoutMs, retries: v.retries }).catch(
      (e: Error) => setRefused(e.message),
    )
  }, [])
  useEffect(() => {
    const unfollow = follow(setLost)
    const tick = setInterval(() => setTick((n) => n + 1), 200)
    const back = () => {
      const v = readUrl()
      player.seek(v.t === undefined ? undefined : v.t * 1000)
      setView(v)
    }
    back()
    addEventListener('popstate', back)
    return () => {
      unfollow()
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
        const state: { database: boolean; problem: string | null; hasRun: boolean; running: boolean } =
          await call('/state')
        if (gone) return
        setDown(state.problem ?? undefined)
        // an address that names a run is asking for that one, so nothing is started over it
        const named = url().has('run') || url().has('compare')
        if (state.database && !state.hasRun && !state.running && !named && !liveSource().final.id)
          await start()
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
    keptRuns()
      .then(setKept)
      .catch(() => setKept([]))
  }, [ended])
  const { at, end, moments } = frame(panels)
  const shownRun = main.final
  const { scenario, variant } = selected(view, shownRun.settings)
  const words = MIGRATIONS[scenario]
  const migrationAlive = running && run.migration.length > 0 && !migrationOver(run)
  const reportRunning = running && run.report.length > 0 && run.report.at(-1)!.end === undefined
  const current = moments.at(-1)!
  const story: Story = shownRun.gone
    ? narrate(shownRun, shownRun.now)
    : before && finished
      ? compare(before.final, shownRun)
      : narrate(current.run, current.now)
  const canAgain =
    finished &&
    shownRun.settings?.variant === 'BOTH' &&
    shownRun.settings.scenario === scenario &&
    shownRun.status === 'DONE' &&
    !shownRun.steppedIn.length
  const safer = shownRun.settings && MIGRATIONS[shownRun.settings.scenario].safer
  const cancel = (target: string) =>
    call('/runs/current/cancel', { target }).catch((e: Error) => setRefused(e.message))
  const traced =
    hover ?? (view.chosen && view.on !== undefined ? { on: view.on, pick: view.chosen } : undefined)
  const panel = moments.find((m) => m.run.id === traced?.on)
  const request = traced?.pick.kind === 'request' ? panel?.run.requests[traced.pick.id - 1] : undefined
  const choose = (on: number, p: Pick | undefined) => {
    const trace = p && (p.kind === 'migration' ? 'migration' : String(p.id))
    if (trace === (url().get('trace') ?? undefined) && (!p || on === view.on)) return
    change({ trace, on: p && on }, url().has('trace'))
  }
  /** The longest of any road on screen. */
  const traceSlowest = () => {
    const found = moments
      .flatMap((m) => {
        const r = counts(m.run, m.now).slowest
        return r ? [{ on: m.run.id, id: r.id, took: latency(r, m.now) }] : []
      })
      .sort((a, b) => b.took - a.took)[0]
    if (found) choose(found.on, { kind: 'request', id: found.id })
  }
  const seek = (t: number) => {
    player.seek(t >= end ? undefined : t)
    setTick((n) => n + 1)
  }
  const rest = () => change({ t: player.t === undefined ? undefined : Math.round(player.t / 1000) }, true)
  const play = () => {
    if (player.playing) {
      seek(frame(panels).at)
      return rest()
    }
    player.play(frame(panels).at, end)
    // the address says where the clock rests, and it is not resting
    change({ t: undefined }, true)
  }
  const sign = lost ? (
    <Sign tone="jam" text="Lost the server." detail="Start it again and this page reconnects by itself." />
  ) : down ? (
    <Sign
      tone="jam"
      text="Road closed: Postgres is not answering."
      detail={`Start it with "docker compose up -d db" and this page carries on by itself. ${down}`}
    />
  ) : running && run.phase === 'running' && quietFor() > 1.5 ? (
    <Sign
      tone="jam"
      text="No answer is coming."
      detail={`Nothing has arrived from the run for ${Math.round(quietFor())} s.`}
    />
  ) : (
    <Sign {...story} />
  )
  const settings = (
    <div className="controls">
      <label className="field">
        Migration
        <select value={scenario} onChange={(e) => change({ migration: e.target.value })}>
          {Object.entries(MIGRATIONS).map(([value, m]) => (
            <option key={value} value={value}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend>What to send down the road</legend>
        {[...SENDS, ...(words.safer ? [['BOTH_SAFER', `Both, ${words.safer.how}`] as const] : [])].map(
          ([value, label]) => (
            <label key={value}>
              <input
                type="radio"
                name="send"
                checked={variant === value}
                onChange={() => change({ send: value })}
              />
              <span>{label}</span>
            </label>
          ),
        )}
      </fieldset>
      <label className="field">
        Report takes
        <select
          value={view.reportSeconds ?? shownRun.settings?.reportSeconds ?? 5}
          onChange={(e) => change({ report: e.target.value })}
        >
          {[3, 5, 8].map((s) => (
            <option key={s} value={s}>
              {s} s
            </option>
          ))}
        </select>
      </label>
      {variant === 'BOTH_SAFER' && words.safer!.retries && (
        <>
          <label className="field">
            lock_timeout, ms
            <input
              type="number"
              min={10}
              max={10000}
              step={10}
              value={view.lockTimeoutMs}
              onChange={(e) => change({ lock_timeout: e.target.value }, true)}
            />
          </label>
          <label className="field">
            retries, 1 s apart
            <input
              type="number"
              min={0}
              max={20}
              value={view.retries}
              onChange={(e) => change({ retries: e.target.value }, true)}
            />
          </label>
        </>
      )}
    </div>
  )
  const note = words.note && <p className="note">{words.note}</p>
  const actions = (
    <div className="actions">
      {running ? (
        <>
          <button onClick={() => cancel('report')} disabled={!reportRunning}>
            Cancel the report
          </button>
          <button onClick={() => cancel('migration')} disabled={!migrationAlive}>
            Cancel the migration
          </button>
          <button onClick={() => cancel('run')}>Stop the run</button>
        </>
      ) : (
        <>
          <button className={canAgain && safer ? '' : 'go'} onClick={() => start()} disabled={lost || !!down}>
            Start{run.gone ? ' again' : ''}: {sendName(variant, scenario)}
          </button>
          {canAgain && safer && (
            <button className="go" onClick={() => start(shownRun.settings)} disabled={lost || !!down}>
              Run it again {safer.how}
            </button>
          )}
        </>
      )}
    </div>
  )
  const trace = (
    <div className="trace">
      <p aria-live={running || player.playing ? 'off' : 'polite'}>
        {panel && traced?.pick.kind === 'migration'
          ? explainMigration(panel.run, panel.now)
          : panel && request && request.due <= panel.now
            ? explain(panel.run, request, panel.now)
            : 'Point at anything slow to see what held it.'}
      </p>
      <button onClick={traceSlowest} disabled={!current.run.requests.length}>
        Trace the longest wait
      </button>
    </div>
  )
  const playback = (
    <div className="playback">
      <button onClick={play} disabled={!finished || !end}>
        {player.playing ? 'Pause' : 'Play'}
      </button>
      <input
        type="range"
        min={0}
        max={end || 1}
        step={STEP}
        value={at}
        disabled={!finished || !end}
        aria-label="Moment of the run"
        aria-valuetext={`${(at / 1e6).toFixed(2)} seconds`}
        onChange={(e) => seek(Number(e.target.value))}
        onPointerUp={rest}
        onKeyUp={rest}
      />
      <output>{(at / 1e6).toFixed(2)} s</output>
      {finished && kept.length > 1 && (
        <select
          aria-label="Show beside it"
          value={before ? before.final.id : ''}
          onChange={(e) => change({ compare: e.target.value || undefined, t: undefined })}
        >
          <option value="">no run beside it</option>
          {kept
            .filter((k) => k.run !== shownRun.id)
            .reverse()
            .map((k) => (
              <option key={k.run} value={k.run}>
                beside: {new Date(k.run).toLocaleTimeString()} {MIGRATIONS[k.settings.scenario].name},{' '}
                {sendName(k.settings.variant, k.settings.scenario)}, {k.settings.reportSeconds} s
                {settingsNote(k.settings)}
              </option>
            ))}
        </select>
      )}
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
        <p role="alert" className="refused">
          The run you were comparing with is no longer kept, so only this one is shown.
        </p>
      )}
      <div className={before ? 'roads two' : 'roads'}>
        {panels.map((p, i) => {
          const m = moments[i]
          return (
            <section key={p === before ? 'before' : 'main'}>
              <Heading
                p={p}
                other={panels[1 - i]}
                moment={m}
                running={running && p === main}
                at={at}
                end={end}
                kept={kept}
              />
              <Road
                view={() => {
                  const now = frame(panels).moments
                  return {
                    ...now[i],
                    compact: !!before,
                    until: Math.max(...panels.map((q) => q.final.now)),
                    // a finished run sets the scale from the start, so the queue beside it does not rescale
                    most: Math.max(
                      ...panels.map((q, j) =>
                        now[j].run === run && running ? worst(run, now[j].now) : worst(q.final, q.final.now),
                      ),
                    ),
                  }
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
        <p>A database migration can make everyone else wait. Watch who, why, and for how long.</p>
      </header>
      {sign}
      {refused && (
        <p role="alert" className="refused">
          {refused}
        </p>
      )}
      {/* the buttons come before the settings, so that choosing lock_timeout cannot move them */}
      {/* on a narrow screen the style sheet puts the road first */}
      <div className="desk">
        <div className="bar">
          {actions}
          {trace}
        </div>
        {settings}
        {note}
        {stage}
      </div>
      <Legend run={shownRun} compact={!!before} />
      {shownRun.settings && (
        <footer>
          <p>
            {shownRun.settings.rate} requests arrive a second, at times fixed by seed {shownRun.settings.seed}
            ; one in five updates a row. {shownRun.settings.pool} connections. Latency is measured from the
            moment a request was due. Locks are read every 40 ms.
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
function Heading({
  p,
  other,
  moment,
  running,
  at,
  end,
  kept,
}: {
  p: Source
  other?: Source
  moment: Moment
  running: boolean
  at: number
  end: number
  kept: Kept[]
}): ReactNode {
  const s = p.final.settings
  if (!s) return null
  const report =
    s.variant === 'MIGRATION_ONLY'
      ? ''
      : ` The report is slowed on purpose: it reads the table, then sleeps for ${s.reportSeconds} s (pg_sleep).`
  if (!other) {
    const tense = running
      ? 'On the road now'
      : p.final.gone
        ? 'As far as it got'
        : at < end
          ? 'Replaying'
          : p.final.id === liveSource().final.id
            ? 'Last run'
            : 'An earlier run'
    return (
      <p className="shown">
        {tense}:{' '}
        <strong>
          {MIGRATIONS[s.scenario].name.toLowerCase()}, {sendName(s.variant, s.scenario)}
        </strong>
        , {s.rate} requests a second{settingsNote(s)}.{report}
      </p>
    )
  }
  // the same settings run more than once: say how far the results spread
  const same = kept.filter((k) => !k.steppedIn && k.status === 'DONE' && sameSettings(k.settings, s))
  const slow = same.map((k) => k.slow)
  const [low, high] = [Math.min(...slow), Math.max(...slow)]
  const spread =
    same.length < 2 || running
      ? ''
      : ` ${same.length} runs with these settings: ${low === high ? `${number(low)} each time` : `${number(low)} to ${number(high)}`} over half a second.`
  const waiting = !running && at < end ? counts(moment.run, moment.now) : undefined
  // part way through, the line also says what is happening, and the slowest time gives up its place
  const o = running ? counts(moment.run, moment.now) : outcome(p.final)
  const result = !o.sent
    ? 'about to start.'
    : `${number(o.slow)} of ${number(o.sent)} over half a second` +
      (running
        ? ' so far.'
        : waiting
          ? '.'
          : `, slowest ${duration((o as ReturnType<typeof outcome>).slowestTime)}.`)
  return (
    <p className="shown">
      <strong>{title(p.final, other.final)}</strong>
      {running ? ', running now' : ''}: {result}
      {spread}
      {waiting && ` Now ${number(waiting.stuck)} stuck, ${number(waiting.waiting)} waiting.`}
    </p>
  )
}

const sameSettings = (a: Settings, b: Settings) =>
  (['scenario', 'variant', 'seed', 'rate', 'pool', 'reportSeconds', 'sampling'] as const).every(
    (k) => a[k] === b[k],
  ) &&
  (!retrying(a) || (a.lockTimeoutMs === b.lockTimeoutMs && a.retries === b.retries))

interface View {
  run: Run
  now: number
  over: boolean
  until: number
  most: number
  compact: boolean
}

function Road({
  view,
  chosen,
  onHover,
  onChoose,
}: {
  view: () => View
  chosen?: Pick
  onHover: (p?: Pick) => void
  onChoose: (p?: Pick) => void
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
      const colours = Object.fromEntries(
        ['asphalt', 'paint', 'amber', 'dark', 'ink', 'faint'].map((name) => [
          name,
          css.getPropertyValue(name === 'dark' ? '--hazard-dark' : `--${name}`).trim(),
        ]),
      ) as unknown as Colours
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
    return pick(
      layout(box.width, v.run, v.until, v.compact),
      v.run,
      v.now,
      e.clientX - box.left,
      e.clientY - box.top,
    )
  }
  const step = (e: KeyboardEvent) => {
    if (e.key === 'Escape') return onChoose(undefined)
    const { run, now } = view()
    const slow = run.requests.filter(
      (r) => r && r.due <= now && latency(r, Math.min(r.end ?? now, now)) > SLOW,
    )
    const moves: Record<string, number> = {
      ArrowRight: 1,
      ArrowLeft: -1,
      PageDown: 100,
      PageUp: -100,
      Home: -Infinity,
      End: Infinity,
    }
    if (!(e.key in moves)) return
    e.preventDefault()
    if (!slow.length) return
    const chosenNow = held.current.chosen
    const current = chosenNow?.kind === 'request' ? slow.findIndex((r) => r.id === chosenNow.id) : -1
    const next = Math.min(
      slow.length - 1,
      Math.max(0, current < 0 && Number.isFinite(moves[e.key]) ? 0 : current + moves[e.key]),
    )
    onChoose({ kind: 'request', id: slow[next].id })
  }
  return (
    <canvas
      ref={canvas}
      tabIndex={0}
      onKeyDown={step}
      role="application"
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
      <li>
        <i className="fast" />A request on a connection. Anything shorter than {duration(tick)} is drawn that
        wide.
      </li>
      <li>
        <i className="stuck" />
        Stuck in Postgres, waiting for a lock.
      </li>
      <li>
        <i className="queued" />
        Waiting for a free connection.
      </li>
      <li>
        <i className="barrier" />
        Barrier: the road is closed from here until the rail above it ends. Half down: the migration never got
        past waiting, or is waiting still. A plain index build closes it to updates only.
      </li>
      <li>
        <i className="hollow" />
        Outline only: failed (solid line) or cancelled (dashed).
      </li>
      <li>With a road focused, the arrow keys step through the slow requests.</li>
    </ul>
  )
}
