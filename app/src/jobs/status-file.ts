/**
 * Job status files. Two shapes are read:
 *
 * 1. The status-file convention (docs/JOBS.md): one JSON file per job, rewritten in place.
 * 2. Event logs: one "<local time> EVENT text" line per step, as many one-off runners write:
 *    RUNNER UP parts A to B | STARTED [part K] | FINISHED [part K] ... | FAILED ... | ALL DONE | TASK REMOVED
 */
import type { JobRow, JobState } from './types'

export interface RawFile {
  name: string
  text: string
  mtime?: number
  /** true, false, or undefined when the file names no pid. */
  pidAlive?: boolean | null
  truncated?: boolean
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** Epoch ms, or an ISO time that names its zone. A time without a zone is refused: it would be a guess. */
export function parseTime(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : undefined
  if (typeof v !== 'string' || !/(Z|[+-]\d{2}:?\d{2})$/.test(v.trim())) return undefined
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : t
}

const STATES: Record<string, JobState> = {
  waiting: 'waiting', running: 'running', paused: 'paused', done: 'done', failed: 'failed',
  // Words the older progress-report.mjs and progress streams write.
  end: 'done', pass: 'done', finished: 'done', fail: 'failed', error: 'failed', run: 'running',
}

export const DEFAULT_HEARTBEAT_S = 300

export function parseStatusJson(f: RawFile, readAt: number, hostNow: number): JobRow | undefined {
  let s: Record<string, unknown>
  try { s = JSON.parse(f.text.replace(/^\uFEFF/, '')) } catch {
    return { id: `file:${f.name}`, name: f.name, kind: 'status file', state: 'unknown', detail: 'The status file is not valid JSON.', updatedAt: f.mtime, readAt }
  }
  if (!s || typeof s !== 'object') return undefined
  const name = str(s.name) ?? f.name.replace(/\.json$/i, '')
  const updatedAt = parseTime(s.updatedAt) ?? f.mtime
  const done = num(s.done), total = num(s.total)
  const word = str(s.state)?.toLowerCase()
  let state: JobState = word ? STATES[word] ?? 'running' : done !== undefined && total !== undefined && total > 0 && done >= total ? 'done' : 'running'
  let detail = state === 'failed' ? str(s.error) ?? str(s.item) : str(s.item)
  if (state === 'running' || state === 'paused' || state === 'waiting') {
    const beat = (num(s.heartbeatS) ?? DEFAULT_HEARTBEAT_S) * 1000
    if (f.pidAlive === false) {
      state = 'stopped'
      detail = 'Its process has ended without a finish or fail line.'
    } else if (updatedAt !== undefined && hostNow - updatedAt > 3 * beat) {
      state = 'silent'
      detail = `No update for over ${Math.round((3 * beat) / 60_000)} min.` + (detail ? ` Last: ${detail}` : '')
    }
  }
  return {
    id: `file:${f.name}`, name, kind: str(s.kind) ?? 'job', state, detail,
    progress: done !== undefined && total !== undefined && total > 0 ? { done, total, unit: str(s.unit) } : undefined,
    startedAt: parseTime(s.startedAt), endedAt: parseTime(s.endedAt), updatedAt, chat: str(s.chat), task: str(s.task), readAt,
  }
}

export interface EventLog {
  state: JobState
  detail?: string
  startedAt?: number
  endedAt?: number
  updatedAt?: number
  /** Parts finished and in total, when the runner names them. */
  partsDone: number
  partsTotal?: number
  currentPart?: number
  partStartedAt?: number
  taskRemoved: boolean
}

/** offsetMin: the host's UTC offset, since these lines carry the host's local time with no zone. */
export function parseEventLog(text: string, offsetMin: number): EventLog | undefined {
  let r: EventLog | undefined
  let finished = new Set<number>()
  const fresh = (): EventLog => { finished = new Set(); return { state: 'waiting', partsDone: 0, taskRemoved: false } }
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})\s+(.*)$/.exec(raw.trim())
    if (!m) continue
    const at = Date.parse(m[1].replace(' ', 'T') + 'Z') - offsetMin * 60_000
    const msg = m[2].trim()
    const part = /\bpart (\d+)\b/i.exec(msg)
    const k = part ? Number(part[1]) : undefined
    const over = r && (r.state === 'done' || r.state === 'failed')
    if (/^RUNNER UP\b/i.test(msg)) {
      r = fresh()
      r.startedAt = at
      const range = /parts (\d+) to (\d+)/i.exec(msg)
      if (range) r.partsTotal = Number(range[2]) - Number(range[1]) + 1
      r.detail = 'The runner is up; no part has started yet.'
    } else if (/^TASK (NOT )?REMOVED\b/i.test(msg)) {
      r = r ?? fresh()
      r.taskRemoved = /^TASK REMOVED/i.test(msg)
      if (!r.taskRemoved) r.detail = [r.detail, msg].filter(Boolean).join(' ')
    } else if (/^ALL DONE\b/i.test(msg)) {
      r = r ?? fresh()
      r.state = 'done'; r.endedAt = at; r.currentPart = undefined; r.detail = msg
    } else if (/^(STARTED|START)\b/i.test(msg)) {
      if (!r || over) { r = fresh(); r.startedAt = at }
      r.state = 'running'; r.currentPart = k; r.partStartedAt = at; r.startedAt ??= at
      r.detail = undefined
    } else if (/^FAILED\b/i.test(msg)) {
      r = r ?? fresh()
      r.state = 'failed'; r.endedAt = at; r.detail = msg
    } else if (/^(FINISHED|DONE)\b/i.test(msg)) {
      r = r ?? fresh()
      if (k === undefined) { r.state = 'done'; r.endedAt = at }
      else { finished.add(k); r.partsDone = finished.size; r.state = 'waiting'; r.currentPart = undefined }
      r.detail = msg
    } else if (r && !over) r.detail = msg
    else if (!r) { r = fresh(); r.state = 'running'; r.startedAt = at; r.detail = msg }
    r.updatedAt = at
  }
  return r
}

/** The last "N of M" count in a log tail. pattern needs two groups: done and total. */
export function lastCount(text: string, pattern?: string): { done: number; total: number } | undefined {
  let re: RegExp
  try { re = new RegExp(pattern ?? String.raw`(\d[\d,]*) of (\d[\d,]*) (?:items|files|rows)`, 'g') } catch { return undefined }
  let last: RegExpExecArray | undefined
  for (const m of text.matchAll(re)) last = m as RegExpExecArray
  if (!last) return undefined
  const done = Number(String(last[1]).replace(/,/g, '')), total = Number(String(last[2]).replace(/,/g, ''))
  return Number.isFinite(done) && total > 0 && done <= total ? { done, total } : undefined
}
