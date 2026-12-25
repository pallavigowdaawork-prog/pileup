// What the live app and the page of recorded runs both show: the sign, the roads, playback and tracing.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  Fragment,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import {
  counts,
  duration,
  explain,
  explainMigration,
  latency,
  MIGRATIONS,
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
  frame,
  isRunning,
  liveSource,
  playback as player,
  STEP,
  type Kept,
  type Moment,
  type Source,
} from './runs.ts'

const SENDS: [Variant, string][] = [
  ['REPORT_ONLY', 'Report only'],
  ['MIGRATION_ONLY', 'Migration only'],
  ['BOTH', 'Both'],
]
export const sendName = (v: Variant, s: Scenario) =>
  v === 'BOTH_SAFER'
    ? `both, ${MIGRATIONS[s].safer!.how}`
    : SENDS.find(([value]) => value === v)![1].toLowerCase()

/** Draws the page afresh a few times a second: the run and the clock are kept outside React. */
export function useTick() {
  const [, setTick] = useState(0)
  useEffect(() => {
    const tick = setInterval(() => setTick((n) => n + 1), 200)
    return () => clearInterval(tick)
  }, [])
}

/** The selections in the address, which back and forward change too. */
export function useAddress(onBack?: () => void) {
  const [view, setView] = useState(readUrl)
  const change = useCallback((changes: Changes, replace = false) => {
    remember(changes, replace)
    setView(readUrl())
  }, [])
  const came = useRef(onBack)
  came.current = onBack
  useEffect(() => {
    const read = () => {
      const v = readUrl()
      player.seek(v.t === undefined ? undefined : v.t * 1000)
      setView(v)
    }
    const back = () => {
      read()
      came.current?.()
    }
    read()
    addEventListener('popstate', back)
    return () => removeEventListener('popstate', back)
  }, [])
  return [view, change] as const
}

/** The migration and what to send, and whatever else is set beside them. */
export function Choices({
  scenario,
  variant,
  onMigration,
  onSend,
  children,
}: {
  scenario: Scenario
  variant: Variant
  onMigration: (scenario: Scenario) => void
  onSend: (variant: Variant) => void
  children?: ReactNode
}) {
  const { safer } = MIGRATIONS[scenario]
  const sends: [Variant, string][] = safer ? [...SENDS, ['BOTH_SAFER', `Both, ${safer.how}`]] : SENDS
  return (
    <div className="controls">
      <label className="field">
        Migration
        <select value={scenario} onChange={(e) => onMigration(e.target.value as Scenario)}>
          {Object.entries(MIGRATIONS).map(([value, m]) => (
            <option key={value} value={value}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend>What to send down the road</legend>
        {sends.map(([value, label]) => (
          <label key={value}>
            <input type="radio" name="send" checked={variant === value} onChange={() => onSend(value)} />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      {children}
    </div>
  )
}

export function Screen({
  panels,
  view,
  change,
  kept = [],
  links,
  sign,
  actions,
  settings,
  note,
  beside,
  notices,
  footnote,
  resting,
  blank,
}: {
  /** The road being watched is last, after any it is compared with. */
  panels: Source[]
  view: ReturnType<typeof readUrl>
  change: (changes: Changes, replace?: boolean) => void
  kept?: Kept[]
  links?: ReactNode
  sign: (current: Moment) => ReactNode
  actions: ReactNode
  settings: ReactNode
  note?: string
  beside?: ReactNode
  notices?: ReactNode
  footnote?: ReactNode
  /** What a heading calls a finished run that is not being played. */
  resting: (p: Source) => string
  blank?: string
}) {
  const [, setTick] = useState(0)
  const [hover, setHover] = useState<{ on: number; pick: Pick }>()
  const live = liveSource()
  const run = live.final
  const running = isRunning(run)
  const finished = !running
  const main = panels.at(-1)!
  const before = panels.length > 1 ? panels[0] : undefined
  const { at, end, moments } = frame(panels)
  const shownRun = main.final
  const current = moments.at(-1)!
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
      {beside}
    </div>
  )
  const stage = (
    <div key="stage" className="stage">
      {playback}
      {notices}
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
                resting={resting}
                blank={blank}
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
  const controls = [
    <div key="bar" className="bar">
      {actions}
      {trace}
    </div>,
    <Fragment key="settings">{settings}</Fragment>,
    note && (
      <p key="note" className="note">
        {note}
      </p>
    ),
  ]
  // on a narrow screen the road comes first, in the page itself, so that Tab goes the way the eye does
  const narrow = matchMedia('(max-width: 600px)').matches
  return (
    <main>
      <header>
        <h1>pileup</h1>
        <p>A database migration can make everyone else wait. Watch who, why, and for how long.</p>
        {links}
      </header>
      {sign(current)}
      {/* the buttons come before the settings, so that choosing lock_timeout cannot move them */}
      <div className="desk">{narrow ? [stage, ...controls] : [...controls, stage]}</div>
      <Legend run={shownRun} compact={!!before} />
      {(shownRun.settings || footnote) && (
        <footer>
          {footnote}
          {shownRun.settings && (
            <>
              <p>
                {shownRun.settings.rate} requests arrive a second, at times fixed by seed{' '}
                {shownRun.settings.seed}; one in five updates a row. {shownRun.settings.pool} connections.
                Latency is measured from the moment a request was due. Locks are read every 40 ms.
              </p>
              <pre>{`report     ${shownRun.reportSql}\nmigration  ${shownRun.migrationSql}`}</pre>
            </>
          )}
        </footer>
      )}
    </main>
  )
}

export function Sign({ tone, text, detail }: Story) {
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
  resting,
  blank,
}: {
  p: Source
  other?: Source
  moment: Moment
  running: boolean
  at: number
  end: number
  kept: Kept[]
  resting: (p: Source) => string
  blank?: string
}): ReactNode {
  const s = p.final.settings
  if (!s) return blank ? <p className="shown">{blank}</p> : null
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
          : resting(p)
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
          ? ' in the whole run.'
          : `, slowest ${duration((o as ReturnType<typeof outcome>).slowestTime)}.`)
  return (
    <p className="shown">
      <strong>{title(p.final, other.final)}</strong>
      {running ? ', running now' : ''}: {result}
      {spread}
      {waiting && ` At this moment: ${number(waiting.stuck)} stuck, ${number(waiting.waiting)} waiting.`}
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
