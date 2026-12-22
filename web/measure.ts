// Runs every variant several times against a running app, one after another, and prints the ranges.
import {
  apply,
  emptyRun,
  latency,
  MIGRATIONS,
  SLOW,
  type Event,
  type Run,
  type Scenario,
  type Variant,
} from './src/model.ts'

const api = 'http://127.0.0.1:8106/api'
const rounds = Number(process.argv[2] ?? 5)
// every scenario: the migration alone, plain with the report, and the safer way where there is one
const cases: { scenario: Scenario; variant: Variant; lockTimeoutMs?: number; sampling?: boolean }[] = [
  { scenario: 'ADD_COLUMN', variant: 'REPORT_ONLY' },
]
for (const scenario of Object.keys(MIGRATIONS) as Scenario[]) {
  cases.push({ scenario, variant: 'MIGRATION_ONLY' }, { scenario, variant: 'BOTH' })
  if (MIGRATIONS[scenario].safer) cases.push({ scenario, variant: 'BOTH_SAFER' })
}
// the check route with a timeout longer than the report, so it never gives up: what the check does by itself
cases.push({ scenario: 'NOT_NULL', variant: 'BOTH_SAFER', lockTimeoutMs: 10_000 })
cases.push(
  { scenario: 'ADD_COLUMN', variant: 'REPORT_ONLY', sampling: false },
  { scenario: 'ADD_COLUMN', variant: 'BOTH', sampling: false },
)

async function once(settings: (typeof cases)[number]) {
  const started = await fetch(`${api}/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(settings),
  })
  if (!started.ok) throw new Error(await started.text())
  const { run } = await started.json()
  // wait out the run before asking for its log, so that asking does not slow it down
  await new Promise((done) => setTimeout(done, 9000))
  for (;;) {
    const events: Event[] = await (await fetch(`${api}/runs/${run}/log`)).json()
    if (events.at(-1)?.type === 'RunEnded') return figures(events)
    await new Promise((done) => setTimeout(done, 1000))
  }
}

function figures(events: Event[]) {
  const run: Run = emptyRun()
  events.forEach((e) => apply(run, e))
  if (run.status !== 'DONE' || run.steppedIn.length)
    throw new Error(`not comparable: ${run.status} ${run.message}`)
  const times = run.requests.map((r) => latency(r, run.now) / 1000).sort((a, b) => a - b)
  const at = (list: number[], share: number) =>
    list[Math.min(list.length - 1, Math.floor(list.length * share))]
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
    // from the first try to the end of the last, and whether traffic had stopped by then
    migrationMs: run.migration.length ? (run.migration.at(-1)!.end! - run.migration[0].start) / 1000 : 0,
    endedAfterTraffic: (run.migration.at(-1)?.end ?? 0) > run.requests.at(-1)!.due ? 1 : 0,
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
  console.log(
    `${settings.scenario} ${settings.variant}${settings.lockTimeoutMs ? ` lock_timeout=${settings.lockTimeoutMs}` : ''}${settings.sampling === false ? ' no-sampler' : ''}: ${range.join(', ')}`,
  )
}
