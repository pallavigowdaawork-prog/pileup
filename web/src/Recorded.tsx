// The page of recorded runs: the same roads, played from logs kept as files. Nothing here talks to a server.
import { useEffect, useRef, useState } from 'react'
import { compare, emptyRun, MIGRATIONS, narrate, outcome, type Story } from './model.ts'
import { readUrl, url, type Changes } from './address.ts'
import { choose, TOUR, tourLine, tourNext, tourStart } from './recorded.ts'
import { call, frame, playback as player, recording, type Kept, type Moment, type Source } from './runs.ts'
import { Choices, Screen, Sign, useAddress, useTick } from './Screen.tsx'

const REPOSITORY = 'https://github.com/pallavigowdaawork-prog/pileup'
const NOTHING: Source[] = [{ final: emptyRun(), at: () => emptyRun() }]
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches
const day = (run: number) =>
  new Date(run).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  })

export default function Recorded() {
  useTick()
  const [tour, setTour] = useState(() => tourStart(readUrl(), still()))
  // whether the next recording to arrive is played from its start
  const autoplay = useRef(tour !== undefined)
  const [view, change] = useAddress(() => {
    autoplay.current = false
    setTour(undefined)
  })
  const [index, setIndex] = useState<Kept[]>()
  const [ready, setReady] = useState<{ key: string; sources: Source[] }>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    call('/runs')
      .then(setIndex)
      .catch(() => setFailed(true))
  }, [attempt])

  const choice = choose(index ?? [], tour === undefined ? view : { variant: TOUR[tour] })
  const { scenario, variant } = choice
  const key = [choice.before, choice.run].filter((id) => id !== undefined).join()

  useEffect(() => {
    if (!key) return
    let stale = false
    setFailed(false)
    Promise.all(key.split(',').map((id) => recording(Number(id))))
      .then((sources) => {
        if (stale) return
        // started here, so that no frame is drawn with the run already finished
        if (autoplay.current) {
          if (still()) player.seek(undefined)
          else player.play(0, Infinity)
          autoplay.current = false
        }
        setReady({ key, sources })
      })
      .catch(() => !stale && setFailed(true))
    return () => {
      stale = true
    }
  }, [key, attempt])

  // the later steps of the tour are fetched early, so that it does not stall between them
  useEffect(() => {
    if (tour !== 0 || !index) return
    for (const v of TOUR) {
      const { run } = choose(index, { variant: v })
      if (run !== undefined) recording(run).catch(() => {})
    }
  }, [index, tour])

  const loading = !failed && (!key || ready?.key !== key)
  const panels = ready?.sources ?? NOTHING

  // a press of the pointer holds the tour still until it is let go, so that nothing moves under a click
  const held = useRef(false)
  const step = useRef(tour)
  step.current = tour
  useEffect(() => {
    if (tour === undefined || ready?.key !== key) return
    const timer = setInterval(() => {
      if (held.current || autoplay.current) return
      const next = tourNext(tour, frame(ready.sources).at, player.playing)
      if (next === tour) return
      autoplay.current = next !== undefined
      setTour(next)
    }, 100)
    return () => clearInterval(timer)
  }, [tour, ready, key])
  useEffect(() => {
    // after the click or key has had its own effect: whatever it chose stands, and otherwise this step does
    const end = () =>
      setTimeout(() => {
        held.current = false
        if (step.current === undefined) return
        if (!url().has('send')) change({ send: TOUR[step.current] }, true)
        step.current = undefined
        setTour(undefined)
      })
    const hold = () => (held.current = true)
    const ends = ['pointerup', 'pointercancel', 'keydown', 'click']
    addEventListener('pointerdown', hold, true)
    ends.forEach((name) => addEventListener(name, end, true))
    return () => {
      removeEventListener('pointerdown', hold, true)
      ends.forEach((name) => removeEventListener(name, end, true))
    }
  }, [change])

  const show = (choices: Changes) => {
    step.current = undefined
    setTour(undefined)
    autoplay.current = true
    player.seek(undefined)
    const gone = { run: undefined, compare: undefined, t: undefined, trace: undefined, on: undefined }
    change({ ...gone, migration: scenario, send: variant, ...choices })
  }

  const main = panels.at(-1)!
  const before = panels.length > 1 ? panels[0] : undefined
  const sign = (current: Moment) => {
    if (failed) return <Sign tone="jam" text="The recording could not be loaded." />
    if (loading) return <Sign tone="calm" text="Loading the recording…" />
    if (tour !== undefined) {
      const { slow, sent } = outcome(main.final)
      return <Sign tone={slow ? 'jam' : 'calm'} text={tourLine(tour, slow, sent)} />
    }
    const story: Story = before ? compare(before.final, main.final) : narrate(current.run, current.now)
    return <Sign {...story} />
  }
  const { safer } = MIGRATIONS[scenario]

  return (
    <Screen
      panels={panels}
      view={view}
      change={change}
      links={<a href={REPOSITORY}>Code on GitHub</a>}
      sign={sign}
      actions={
        <div className="actions">
          {failed && (
            <button className="go" onClick={() => (setFailed(false), setAttempt((n) => n + 1))}>
              Try again
            </button>
          )}
          {safer && (
            // kept in its place during the tour, so that nothing moves when it appears; beside the plain
            // run it plays the two again, so that it never takes the focus away with it
            <button
              className={tour === undefined ? 'go' : 'go unseen'}
              onClick={() => {
                if (variant !== 'BOTH_SAFER') return show({ send: 'BOTH_SAFER' })
                if (!still()) player.play(0, Infinity)
                change({ t: undefined }, true)
              }}
            >
              Watch it again {safer.how}
            </button>
          )}
        </div>
      }
      settings={
        <Choices
          scenario={scenario}
          variant={variant}
          onMigration={(migration) => show({ migration, send: variant === 'BOTH_SAFER' ? 'BOTH' : variant })}
          onSend={(send) => show({ send })}
        />
      }
      note={MIGRATIONS[scenario].note}
      resting={(p) => `Recorded on ${day(p.final.id)}`}
      blank={failed ? 'Nothing to show yet.' : loading ? 'Loading the recording…' : undefined}
      footnote={
        !!main.final.id && (
          <p>
            Each road is one run, recorded on one laptop on {day(main.final.id)}; it is not an average.{' '}
            <a href={`${REPOSITORY}#run-it`}>Run it yourself</a> to watch it live, cancel things and change
            the settings.
          </p>
        )
      }
    />
  )
}
