// Records the runs that the static page plays, against a running app, strictly one after another.
// `node record.ts` records every pair of migration and variant; `node record.ts INDEX COLUMN_TYPE:BOTH`
// only those named. A log is saved as the server gave it, and never edited.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { once } from './once.ts'
import { MIGRATIONS, type Scenario, type Variant } from './src/model.ts'
import { refusal, summary } from './src/recorded.ts'
import type { Kept } from './src/runs.ts'

const folder = new URL('./recordings/', import.meta.url)
const file = (name: string | number) => new URL(`${name}.json`, folder)

const all = (Object.keys(MIGRATIONS) as Scenario[]).flatMap((scenario) =>
  (['REPORT_ONLY', 'MIGRATION_ONLY', 'BOTH', 'BOTH_SAFER'] as Variant[])
    .filter((variant) => variant !== 'BOTH_SAFER' || MIGRATIONS[scenario].safer)
    .map((variant) => ({ scenario, variant })),
)
const names = process.argv.slice(2)
const pairs = all.filter(
  (p) => !names.length || names.includes(p.scenario) || names.includes(`${p.scenario}:${p.variant}`),
)
const unknown = names.filter((n) => !all.some((p) => n === p.scenario || n === `${p.scenario}:${p.variant}`))
if (unknown.length) throw new Error(`no such run: ${unknown.join(', ')}`)

const logs = () =>
  readdirSync(folder)
    .filter((f) => /^\d+\.json$/.test(f))
    .map((f) => summary(JSON.parse(readFileSync(new URL(f, folder), 'utf8'))))
const samePair = (a: Kept['settings'], b: { scenario: Scenario; variant: Variant }) =>
  a.scenario === b.scenario && a.variant === b.variant

mkdirSync(folder, { recursive: true })
for (const pair of pairs) {
  const name = `${pair.scenario}:${pair.variant}`
  let recorded = false
  for (let attempt = 1; attempt <= 3 && !recorded; attempt++) {
    const { run, text, events } = await once(pair)
    const why = refusal(events)
    if (why) {
      console.log(`${name}: refused (attempt ${attempt} of 3): ${why}`)
      continue
    }
    const old = logs().filter((k) => samePair(k.settings, pair))
    writeFileSync(file(run), text)
    for (const k of old) rmSync(file(k.run))
    const kept = summary(events)
    console.log(`${name}: recorded as ${run}, ${kept.slow} over half a second`)
    recorded = true
  }
  if (!recorded) console.log(`${name}: NOT RECORDED`)
}
const index = logs().sort((a, b) => a.run - b.run)
writeFileSync(file('index'), JSON.stringify(index))

let raw = 0
let packed = 0
for (const f of readdirSync(folder)) {
  raw += statSync(new URL(f, folder)).size
  packed += gzipSync(readFileSync(new URL(f, folder))).length
}
console.log(`${index.length} recordings, ${raw} bytes, ${packed} gzipped`)
