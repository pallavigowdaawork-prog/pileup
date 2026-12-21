// Runs every variant several times against a running app, one after another, and prints the ranges.
import { apply, emptyRun, latency, SLOW, type Event, type Run, type Variant } from './src/model.ts'

const api = 'http://127.0.0.1:8106/api'
const rounds = Number(process.argv[2] ?? 5)
const cases: { variant: Variant; reportSeconds: number; sampling: boolean }[] = []
for (const reportSeconds of [3, 5]) {
  for (const variant of ['REPORT_ONLY', 'MIGRATION_ONLY', 'BOTH', 'BOTH_LOCK_TIMEOUT'] as const) cases.push({ variant, reportSeconds, sampling: true })
}
for (const variant of ['REPORT_ONLY', 'BOTH'] as const) cases.push({ variant, reportSeconds: 3, sampling: false })

async function once(settings: (typeof cases)[number]) {
  const started = await fetch(`${api}/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) })
  if (!started.ok) throw new Error(await started.text())
  // wait out the run before asking for its log, so that asking does not slow it down
  await new Promise((done) => setTimeout(done, (settings.reportSeconds + 4) * 1000))
  for (;;) {
    const events: Event[] = await (await fetch(`${api}/runs/current/log`)).json()
    if (events.at(-1)?.type === 'RunEnded') return figures(events)
    await new Promise((done) => setTimeout(done, 1000))
  }
}

function figures(events: Event[]) {
  const run: Run = emptyRun()
  events.forEach((e) => apply(run, e))
  if (run.status !== 'DONE' || run.steppedIn.length) throw new Error(`not comparable: ${run.status} ${run.message}`)
  const times = run.requests.map((r) => latency(r, run.now) / 1000).sort((a, b) => a - b)
  const at = (list: number[], share: number) => list[Math.min(list.length - 1, Math.floor(list.length * share))]
  const lag = events.flatMap((e) => (e.type === 'Due' ? [(e.sent - e.t) / 1000] : [])).sort((a, b) => a - b)
  const took = events.flatMap((e) => (e.type === 'Sample' ? [e.took / 1000] : [])).sort((a, b) => a - b)
  return {
    sent: times.length,
    ended: run.requests.filter((r) => r.outcome).length,
    notCompleted: run.requests.filter((r) => r.outcome !== 'COMPLETED').length,
    over500ms: times.filter((t) => t > SLOW / 1000).length,
    worstMs: times.at(-1)!,
    p99Ms: at(times, 0.99),
    p50Ms: at(times, 0.5),
    sendLagP99Ms: at(lag, 0.99),
    sampleP50Ms: took.length ? at(took, 0.5) : 0,
    sampleMaxMs: took.at(-1) ?? 0,
    attempts: run.migration.length,
  }
}

const results = cases.map(() => [] as ReturnType<typeof figures>[])
// round by round, so that a slow spell on the machine does not land on one variant
for (let round = 0; round < rounds; round++) {
  for (const [i, settings] of cases.entries()) results[i].push(await once(settings))
  console.error(`round ${round + 1} of ${rounds} done`)
}
for (const [i, settings] of cases.entries()) {
  const range = Object.keys(results[i][0]).map((key) => {
    const values = results[i].map((r) => r[key as keyof typeof r])
    const [low, high] = [Math.min(...values), Math.max(...values)].map((v) => Math.round(v * 10) / 10)
    return `${key} ${low === high ? low : `${low}-${high}`}`
  })
  console.log(`${settings.variant} report=${settings.reportSeconds}s${settings.sampling ? '' : ' no-sampler'}: ${range.join(', ')}`)
}
