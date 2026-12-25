import { useCallback, useEffect, useState } from 'react'
import {
  compare,
  MIGRATIONS,
  migrationOver,
  narrate,
  settingsNote,
  type Run,
  type Scenario,
  type Settings,
  type Story,
  type Variant,
} from './model.ts'
import { nothingToShow, readUrl, url } from './address.ts'
import {
  call,
  follow,
  isRunning,
  keptRuns,
  liveSource,
  playback as player,
  quietFor,
  useRecorded,
  type Kept,
  type Moment,
  type Source,
} from './runs.ts'
import { Choices, Screen, sendName, Sign, useAddress, useTick } from './Screen.tsx'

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
  useTick()
  const [view, change] = useAddress()
  const [lost, setLost] = useState(false)
  const [down, setDown] = useState<string>()
  const [refused, setRefused] = useState<string>()
  const [kept, setKept] = useState<Kept[]>([])
  const live = liveSource()
  const run = live.final
  const running = isRunning(run)
  const fetched = useRecorded(!running && view.shown !== run.id ? view.shown : undefined)
  const main: Source = fetched && fetched !== 'gone' ? fetched : live
  const earlier = useRecorded(view.before !== main.final.id ? view.before : undefined)
  const before = earlier === 'gone' ? undefined : earlier
  const panels = before ? [before, main] : [main]
  const finished = !running
  const start = useCallback(
    async (again?: Run) => {
      const v = readUrl()
      const shown = liveSource().final.settings
      setRefused(undefined)
      player.seek(undefined)
      // a second run keeps the first beside it, and is sent exactly what the first was sent
      change({
        compare: again?.id,
        run: undefined,
        t: undefined,
        trace: undefined,
        on: undefined,
        ...(again && {
          migration: again.settings!.scenario,
          send: 'BOTH_SAFER',
          report: again.settings!.reportSeconds,
        }),
      })
      const settings = again
        ? { ...again.settings, variant: 'BOTH_SAFER' }
        : { reportSeconds: v.reportSeconds ?? shown?.reportSeconds, ...selected(v, shown) }
      await call('/runs', { ...settings, lockTimeoutMs: v.lockTimeoutMs, retries: v.retries }).catch(
        (e: Error) => setRefused(e.message),
      )
    },
    [change],
  )
  useEffect(() => follow(setLost), [])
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
        const asked = readUrl()
        const named = asked.shown !== undefined || asked.before !== undefined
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
    if (!url().has('run')) change({ run: ended }, true)
    keptRuns()
      .then(setKept)
      .catch(() => setKept([]))
  }, [ended, change])
  const shownRun = main.final
  const { scenario, variant } = selected(view, shownRun.settings)
  const words = MIGRATIONS[scenario]
  const migrationAlive = running && run.migration.length > 0 && !migrationOver(run)
  const reportRunning = running && run.report.length > 0 && run.report.at(-1)!.end === undefined
  const story = (current: Moment): Story =>
    shownRun.gone
      ? narrate(shownRun, shownRun.now)
      : before && finished
        ? compare(before.final, shownRun)
        : narrate(current.run, current.now)
  const missing = nothingToShow(view.shown, fetched, earlier, run.id)
  const canAgain =
    finished &&
    shownRun.settings?.variant === 'BOTH' &&
    shownRun.settings.scenario === scenario &&
    shownRun.status === 'DONE' &&
    !shownRun.steppedIn.length
  const safer = shownRun.settings && MIGRATIONS[shownRun.settings.scenario].safer
  const cancel = (target: string) =>
    call('/runs/current/cancel', { target }).catch((e: Error) => setRefused(e.message))
  const sign = (current: Moment) =>
    lost ? (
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
      <Sign {...(missing ?? story(current))} />
    )
  const settings = (
    <Choices
      scenario={scenario}
      variant={variant}
      onMigration={(migration) => change({ migration })}
      onSend={(send) => change({ send })}
    >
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
    </Choices>
  )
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
            <button className="go" onClick={() => start(shownRun)} disabled={lost || !!down}>
              Run it again {safer.how}
            </button>
          )}
        </>
      )}
    </div>
  )
  return (
    <Screen
      panels={panels}
      view={view}
      change={change}
      kept={kept}
      sign={(current) => (
        <>
          {sign(current)}
          {refused && (
            <p role="alert" className="refused">
              {refused}
            </p>
          )}
        </>
      )}
      actions={actions}
      settings={settings}
      note={words.note}
      beside={
        finished &&
        kept.length > 1 && (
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
        )
      }
      notices={
        <>
          {!missing && !running && view.shown !== undefined && fetched === 'gone' && (
            <p role="alert" className="refused">
              The run this address names is no longer kept{run.id ? ', so the latest one is shown' : ''}.
            </p>
          )}
          {!missing && view.before !== undefined && earlier === 'gone' && (
            <p role="alert" className="refused">
              The run you were comparing with is no longer kept, so only this one is shown.
            </p>
          )}
        </>
      }
      resting={(p) => (p.final.id === liveSource().final.id ? 'Last run' : 'An earlier run')}
    />
  )
}
