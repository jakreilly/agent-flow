/** Measured speed and ETA. No ETA is given until there is enough measured change. */

const MIN = 60_000

export interface QuietWindow { from: string; to: string }

const minutes = (hm: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hm); return m ? (Number(m[1]) * 60 + Number(m[2])) % 1440 : NaN }

/** End of the window that covers t, or undefined when t is outside it. Times are the host's local clock. */
export function windowEnd(t: number, w: QuietWindow, offsetMin: number): number | undefined {
  const from = minutes(w.from), to = minutes(w.to)
  if (Number.isNaN(from) || Number.isNaN(to) || from === to) return undefined
  const localMs = t + offsetMin * MIN
  const day = Math.floor(localMs / (1440 * MIN)) * 1440 * MIN
  const len = (to - from + 1440) % 1440
  // Yesterday's window can still be open when it runs past midnight.
  for (const d of [day - 1440 * MIN, day]) {
    const start = d + from * MIN
    if (localMs >= start && localMs < start + len * MIN) return start + len * MIN - offsetMin * MIN
  }
  return undefined
}

export function nextWindowStart(t: number, w: QuietWindow, offsetMin: number): number | undefined {
  const from = minutes(w.from)
  if (Number.isNaN(from)) return undefined
  const localMs = t + offsetMin * MIN
  let start = Math.floor(localMs / (1440 * MIN)) * 1440 * MIN + from * MIN
  if (start <= localMs) start += 1440 * MIN
  return start - offsetMin * MIN
}

/** When workMs of work ends, if it starts at t and stops during every quiet window. */
export function addWork(t: number, workMs: number, w: QuietWindow | undefined, offsetMin: number): number {
  if (!w || Number.isNaN(minutes(w.from)) || Number.isNaN(minutes(w.to))) return t + workMs
  let left = workMs
  for (let i = 0; i < 2000; i++) {
    const end = windowEnd(t, w, offsetMin)
    if (end !== undefined) { t = end; continue }
    const next = nextWindowStart(t, w, offsetMin) ?? Infinity
    if (t + left <= next) return t + left
    left -= next - t
    t = next
  }
  return t + left
}

interface Track { key: string; points: Array<{ at: number; done: number }>; changedAt: number; firstAt: number; seenAt: number; rate?: number }

export interface Measured {
  rate?: number
  /** Length of the measurement, ms. */
  spanMs: number
  /** Last time the count was seen to change (or first seen at all). */
  changedAt: number
}

/** Remembers counts between reads and turns them into a speed over the last half hour. */
export class RateBook {
  private tracks = new Map<string, Track>()
  private sweptAt = 0
  constructor(private windowMs = 30 * MIN, private minSpanMs = 3 * MIN) {}

  /** segment changes when the count restarts (a new part): the old speed is kept until the new one is measured. */
  add(id: string, segment: string, done: number, at: number): Measured {
    this.forget(at)
    let t = this.tracks.get(id)
    const last = t?.points[t.points.length - 1]
    if (!t || t.key !== segment || (last && done < last.done)) {
      t = { key: segment, points: [], changedAt: at, firstAt: at, seenAt: at, rate: t?.rate }
      this.tracks.set(id, t)
    } else if (last && done !== last.done) t.changedAt = at
    t.seenAt = at
    if (!last || t.points.length === 0 || at > last.at) t.points.push({ at, done })
    while (t.points.length > 2 && at - t.points[1].at >= this.windowMs) t.points.shift()
    const a = t.points[0], b = t.points[t.points.length - 1]
    const spanMs = b.at - a.at
    if (spanMs >= this.minSpanMs) t.rate = b.done > a.done ? (b.done - a.done) / (spanMs / 1000) : undefined
    return { rate: t.rate, spanMs, changedAt: t.changedAt }
  }

  /** Forget the points, keep the speed: used while a job is paused, so the pause is not counted as slow work. */
  pause(id: string, at: number) {
    const t = this.tracks.get(id)
    if (t) { t.points = []; t.changedAt = at; t.seenAt = at }
  }

  /** Jobs not seen for a day have ended: their tracks are dropped, so the book does not grow for ever. */
  private forget(at: number) {
    if (at - this.sweptAt < 3600_000) return
    this.sweptAt = at
    for (const [id, t] of this.tracks) if (at - t.seenAt > 24 * 3600_000) this.tracks.delete(id)
  }

  get size() { return this.tracks.size }
}
