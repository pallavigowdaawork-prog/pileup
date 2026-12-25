// One run against a running app, waited out. measure.ts and record.ts share it.
import type { Event } from './src/model.ts'

const api = 'http://127.0.0.1:8106/api'

/** Starts a run and returns its log once it has ended, both as the server sent it and parsed. */
export async function once(settings: object): Promise<{ run: number; text: string; events: Event[] }> {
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
    const text = await (await fetch(`${api}/runs/${run}/log`)).text()
    const events: Event[] = JSON.parse(text)
    if (events.at(-1)?.type === 'RunEnded') return { run, text, events }
    await new Promise((done) => setTimeout(done, 1000))
  }
}
