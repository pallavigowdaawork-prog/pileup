// The road: time runs left to right, one lane per connection, the queue for a connection on the slip road below.
import { blockedUntil, duration, number, type Attempt, type Request, type Run } from './model.ts'

export type Pick = { kind: 'request'; id: number } | { kind: 'migration' }

const AXIS = 18
const CAPTION = 20
const BAND = 26
const SLIP = 130
/** A request shorter than this many pixels is still drawn this wide, or most would be invisible. */
export const tickWidth = (width: number) => (width < 600 ? 1 : 2)

export function layout(width: number, run: Run) {
  const pool = run.settings?.pool ?? 40
  const lane = width < 600 || pool > 48 ? 5 : 6
  const reportY = AXIS + CAPTION
  const migrationY = reportY + BAND + CAPTION
  const roadY = migrationY + BAND + CAPTION
  const slipY = roadY + pool * lane + CAPTION
  const seconds = run.settings ? run.settings.reportSeconds + 3 : 8
  return { width, pool, lane, reportY, migrationY, roadY, slipY, height: slipY + SLIP, end: seconds * 1_000_000 + 200_000 }
}
type Layout = ReturnType<typeof layout>

const span = (l: Layout, now: number) => Math.max(l.end, now)
const scale = (l: Layout, now: number) => (t: number) => (t / span(l, now)) * l.width

export interface Colours { asphalt: string; paint: string; amber: string; dark: string; ink: string; faint: string }

function tile(ctx: CanvasRenderingContext2D, width: number, height: number, draw: (c: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  draw(canvas.getContext('2d')!)
  return ctx.createPattern(canvas, 'repeat')!
}

const stripes = (ctx: CanvasRenderingContext2D, size: number, back: string, front: string) =>
  tile(ctx, size, size, (c) => {
    c.fillStyle = back
    c.fillRect(0, 0, size, size)
    c.strokeStyle = front
    c.lineWidth = size * 0.3
    for (const shift of [-size, 0, size]) {
      c.beginPath()
      c.moveTo(shift, size)
      c.lineTo(shift + size, 0)
      c.stroke()
    }
  })

export function draw(ctx: CanvasRenderingContext2D, l: Layout, run: Run, now: number, chosen: Pick | undefined, c: Colours) {
  const x = scale(l, now)
  const hatch = stripes(ctx, 5, c.amber, c.dark)
  const barrier = stripes(ctx, 10, c.amber, c.dark)
  ctx.clearRect(0, 0, l.width, l.height)
  ctx.textBaseline = 'middle'

  axis(ctx, l, now, c)
  caption(ctx, c, 'The report', l.reportY)
  caption(ctx, c, 'The migration', l.migrationY)
  caption(ctx, c, `The road: ${l.pool} connections, one lane each`, l.roadY)
  caption(ctx, c, 'Slip road: waiting for a free connection', l.slipY)
  ctx.fillStyle = c.asphalt
  for (const [y, h] of [[l.reportY, BAND], [l.migrationY, BAND], [l.roadY, l.pool * l.lane], [l.slipY, SLIP]]) ctx.fillRect(0, y, l.width, h)

  ctx.strokeStyle = c.paint
  ctx.globalAlpha = 0.16
  ctx.setLineDash([9, 11])
  ctx.beginPath()
  for (let i = 1; i < l.pool; i++) {
    ctx.moveTo(0, l.roadY + i * l.lane + 0.5)
    ctx.lineTo(l.width, l.roadY + i * l.lane + 0.5)
  }
  ctx.stroke()
  ctx.setLineDash([])
  ctx.globalAlpha = 1

  lorry(ctx, l, run, now, c)
  migrations(ctx, l, run, now, c, barrier)

  for (const r of run.requests) if (r && r.start !== undefined && r.start <= now) vehicle(ctx, l, r, now, c, hatch)
  queue(ctx, l, run, now, c)

  // the barrier across the road: half way while the migration waits, right across once it has the table
  const gate = (at: number, length: number) => {
    // edged in dark and then pale, so it stands out from the striped vehicles behind it
    for (const [edge, colour] of [[3, c.paint], [1.5, c.dark]] as const) {
      ctx.fillStyle = colour
      ctx.fillRect(at - 4 - edge, l.roadY - 4 - edge, 8 + 2 * edge, length + 2 * edge)
    }
    ctx.fillStyle = barrier
    ctx.fillRect(at - 4, l.roadY - 4, 8, length)
  }
  for (const m of run.migration) {
    if (m.start > now) continue
    if (m.blockedFrom !== undefined) gate(x(m.start), (l.pool * l.lane) / 2 + 4)
    if (m.outcome === 'COMPLETED' && m.end! <= now) gate(x(m.blockedTo ?? m.start), l.pool * l.lane + 8)
  }

  if (run.phase === 'running') {
    ctx.fillStyle = c.paint
    ctx.fillRect(x(now) - 1, l.reportY, 1.5, l.height - l.reportY)
  }
  if (chosen?.kind === 'request') mark(ctx, l, run.requests[chosen.id - 1], now, c)
  if (chosen?.kind === 'migration') {
    ctx.strokeStyle = c.paint
    ctx.lineWidth = 2
    ctx.strokeRect(1, l.migrationY + 1, l.width - 2, BAND - 2)
    ctx.lineWidth = 1
  }
}

function axis(ctx: CanvasRenderingContext2D, l: Layout, now: number, c: Colours) {
  const x = scale(l, now)
  const step = Math.ceil(span(l, now) / 1_000_000 / (l.width / 56))
  ctx.font = '400 12px "Overpass Mono", monospace'
  ctx.fillStyle = c.faint
  for (let s = 0; s * 1_000_000 <= span(l, now); s += step) {
    const at = x(s * 1_000_000)
    ctx.textAlign = s === 0 ? 'left' : at > l.width - 20 ? 'right' : 'center'
    ctx.fillText(`${s} s`, Math.min(at, l.width), AXIS / 2)
  }
  ctx.textAlign = 'left'
}

function caption(ctx: CanvasRenderingContext2D, c: Colours, text: string, bandY: number) {
  ctx.font = '700 13px Overpass, sans-serif'
  ctx.fillStyle = c.ink
  ctx.fillText(text, 0, bandY - CAPTION / 2)
}

/** A label inside a bar if it fits, after it if not, before it if there is no room after. */
function label(ctx: CanvasRenderingContext2D, l: Layout, text: string, x0: number, x1: number, y: number, inside: string, outside: string) {
  ctx.font = '700 12px Overpass, sans-serif'
  const width = ctx.measureText(text).width + 12
  const [at, colour] = x1 - x0 >= width ? [x0 + 6, inside] : x1 + width <= l.width ? [x1 + 6, outside] : [x0 - width, outside]
  if (x1 - x0 >= width) {
    ctx.fillStyle = inside === outside ? 'transparent' : outside
    ctx.fillRect(at - 3, y - 8, width - 6, 16)
  }
  ctx.fillStyle = colour
  ctx.fillText(text, at, y)
}

function ghost(ctx: CanvasRenderingContext2D, l: Layout, c: Colours, x0: number, x1: number, y: number, text: string) {
  ctx.strokeStyle = c.paint
  ctx.globalAlpha = 0.6
  ctx.setLineDash([4, 4])
  ctx.strokeRect(x0, y + 5, x1 - x0, BAND - 10)
  ctx.setLineDash([])
  label(ctx, l, text, x0, x1, y + BAND / 2, c.paint, c.paint)
  ctx.globalAlpha = 1
}

function lorry(ctx: CanvasRenderingContext2D, l: Layout, run: Run, now: number, c: Colours) {
  const x = scale(l, now)
  const y = l.reportY
  const report = run.report.at(-1)
  if (!report || report.start > now) {
    if (run.settings?.variant !== 'MIGRATION_ONLY' && run.phase !== 'ended') {
      ghost(ctx, l, c, x(run.reportAtMs * 1000), x(run.reportAtMs * 1000 + (run.settings?.reportSeconds ?? 5) * 1e6), y, 'due here')
    } else label(ctx, l, 'none in this run', 0, 0, y + BAND / 2, c.paint, c.paint)
    return
  }
  const x0 = x(report.start)
  const x1 = x(Math.min(report.end ?? now, now))
  const cab = Math.min(12, (x1 - x0) / 3)
  ctx.fillStyle = c.paint
  ctx.fillRect(x0, y + 4, x1 - x0 - cab - 2, BAND - 8)
  ctx.fillRect(x1 - cab, y + 7, cab, BAND - 14)
  const state = report.outcome === 'CANCELLED' ? 'cancelled after' : report.outcome ? 'finished in' : 'holding the table for'
  label(ctx, l, `report ${state} ${duration((report.end ?? now) - report.start)}`, x0, x1, y + BAND / 2, c.dark, c.paint)
}

function migrations(ctx: CanvasRenderingContext2D, l: Layout, run: Run, now: number, c: Colours, barrier: CanvasPattern) {
  const x = scale(l, now)
  const y = l.migrationY
  if (!run.migration.length) {
    if (run.settings?.variant !== 'REPORT_ONLY' && run.phase !== 'ended') {
      ghost(ctx, l, c, x(run.migrationAtMs * 1000), x(run.migrationAtMs * 1000) + 6, y, 'due here')
    } else label(ctx, l, 'none in this run', 0, 0, y + BAND / 2, c.paint, c.paint)
    return
  }
  let last: Attempt | undefined
  for (const m of run.migration) {
    if (m.start > now) break
    last = m
    const waitedTo = m.blockedFrom === undefined ? m.start : blockedUntil(m, now)
    ctx.fillStyle = barrier
    ctx.fillRect(x(m.start), y + BAND / 2 - 1, x(waitedTo) - x(m.start), BAND / 2 - 3)
    if (m.outcome === 'COMPLETED') ctx.fillRect(x(m.blockedTo ?? m.start), y + 2, Math.max(4, x(m.end!) - x(m.blockedTo ?? m.start)), BAND - 4)
    if (m.outcome === 'LOCK_TIMEOUT') {
      ctx.fillStyle = c.paint
      ctx.fillRect(x(m.end!), y + 6, 1.5, BAND - 12)
    }
  }
  if (!last) return
  const state = last.outcome === 'COMPLETED' ? 'done' : last.outcome === 'CANCELLED' ? 'cancelled'
    : last.outcome === 'LOCK_TIMEOUT' ? `gave up, try ${last.attempt}` : last.outcome === 'FAILED' ? 'failed'
    : last.blockedFrom !== undefined ? `waiting ${duration(now - last.start)} for the table` : 'running'
  const end = x(Math.min(last.end ?? now, now))
  label(ctx, l, state, end + 4, end + 4, y + BAND / 2, c.paint, c.paint)
}

function vehicle(ctx: CanvasRenderingContext2D, l: Layout, r: Request, now: number, c: Colours, hatch: CanvasPattern) {
  const x = scale(l, now)
  const x0 = x(r.start!)
  const width = Math.max(tickWidth(l.width), x(Math.min(r.end ?? now, now)) - x0)
  const y = l.roadY + r.lane! * l.lane + 1
  const height = l.lane - 1.5
  if (r.outcome === 'FAILED' || r.outcome === 'CANCELLED') {
    // hollow, and dashed when cancelled
    ctx.strokeStyle = c.paint
    ctx.setLineDash(r.outcome === 'CANCELLED' ? [3, 2] : [])
    ctx.strokeRect(x0, y + 0.5, width, height - 1)
    ctx.setLineDash([])
    return
  }
  ctx.fillStyle = c.paint
  ctx.fillRect(x0, y, width, height)
  if (r.blockedFrom !== undefined && r.blockedFrom <= now) {
    ctx.fillStyle = hatch
    ctx.fillRect(x(r.blockedFrom), y, x(Math.min(blockedUntil(r, now), now)) - x(r.blockedFrom), height)
  }
}

/** How many were queueing at each pixel's moment. */
export function depths(run: Run, now: number, width: number, total: number): Int32Array {
  const change = new Int32Array(width + 1)
  const column = (t: number) => Math.min(width, Math.max(0, Math.ceil((t / total) * width)))
  for (const r of run.requests) {
    if (!r?.queued || r.due > now) continue
    const left = Math.min(r.start ?? r.end ?? now, now)
    change[column(r.due)]++
    change[column(left)]--
  }
  for (let i = 1; i < width; i++) change[i] += change[i - 1]
  return change.subarray(0, width)
}

function queue(ctx: CanvasRenderingContext2D, l: Layout, run: Run, now: number, c: Colours) {
  const width = Math.floor(l.width)
  const depth = depths(run, now, width, span(l, now))
  let peak = 0
  let at = 0
  depth.forEach((d, i) => {
    if (d > peak) [peak, at] = [d, i]
  })
  const full = Math.max(l.pool, Math.ceil(peak / 200) * 200)
  const cars = tile(ctx, 6, 4, (t) => {
    t.fillStyle = c.paint
    t.fillRect(0, 1, 5, 3)
  })
  ctx.fillStyle = cars
  depth.forEach((d, i) => {
    const h = Math.round((d / full) * (SLIP - 22))
    if (h) ctx.fillRect(i, l.slipY + SLIP - h, 1, h)
  })
  ctx.font = '700 13px Overpass, sans-serif'
  const text = peak ? `${number(peak)} waiting at the worst moment` : 'nobody has had to wait'
  const room = ctx.measureText(text).width
  ctx.fillStyle = c.paint
  ctx.fillText(text, Math.max(6, Math.min(at - room / 2, l.width - room - 6)), peak ? l.slipY + 11 : l.slipY + SLIP / 2)
}

/** The chosen request: its wait for a connection on the slip road, and a box round it on its lane. */
function mark(ctx: CanvasRenderingContext2D, l: Layout, r: Request | undefined, now: number, c: Colours) {
  if (!r || r.due > now) return
  const x = scale(l, now)
  const onRoad = r.start !== undefined && r.start <= now
  const left = Math.min(r.start ?? r.end ?? now, now)
  const slip = l.slipY + SLIP - 10
  const lane = onRoad ? l.roadY + r.lane! * l.lane + l.lane / 2 : 0
  ctx.strokeStyle = c.amber
  if (r.queued) {
    // edged in dark, or it is lost against the pale queue
    for (const [width, colour] of [[7, c.dark], [3, c.amber]] as const) {
      ctx.lineWidth = width
      ctx.strokeStyle = colour
      ctx.beginPath()
      ctx.moveTo(x(r.due), slip - 8)
      ctx.lineTo(x(r.due), slip + 8)
      ctx.moveTo(x(r.due), slip)
      ctx.lineTo(x(left), slip)
      ctx.stroke()
    }
    if (onRoad) {
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x(left), slip)
      ctx.lineTo(x(left), lane)
      ctx.stroke()
    }
  }
  if (onRoad) {
    const x0 = x(r.start!)
    ctx.lineWidth = 2
    ctx.strokeRect(x0 - 2, lane - l.lane / 2 - 2, Math.max(tickWidth(l.width), x(Math.min(r.end ?? now, now)) - x0) + 4, l.lane + 4)
  }
  ctx.lineWidth = 1
}

export function pick(l: Layout, run: Run, now: number, px: number, py: number): Pick | undefined {
  const x = scale(l, now)
  if (py >= l.migrationY && py < l.migrationY + BAND) return run.migration.length ? { kind: 'migration' } : undefined
  let found: Request | undefined
  if (py >= l.roadY && py < l.roadY + l.pool * l.lane) {
    const lane = Math.floor((py - l.roadY) / l.lane)
    // of those under the pointer, the one that took longest
    for (const r of run.requests) {
      if (!r || r.lane !== lane || r.start! > now) continue
      if (px < x(r.start!) - 4 || px > Math.max(x(r.start!) + tickWidth(l.width), x(r.end ?? now)) + 4) continue
      if (!found || (r.end ?? now) - r.due > (found.end ?? now) - found.due) found = r
    }
  } else if (py >= l.slipY) {
    // the one that had been queueing longest at that moment
    const t = (px / l.width) * span(l, now)
    found = run.requests.find((r) => r?.queued && r.due <= t && t < (r.start ?? r.end ?? now))
  }
  return found && { kind: 'request', id: found.id }
}
