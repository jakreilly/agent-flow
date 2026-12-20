/**
 * Collectors: each reads one kind of thing on a host and returns rows and facts.
 * A new host only lists collectors in the local config; a new kind of source is one entry in COLLECTORS.
 */
import { execFile } from 'child_process'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import type { FleetSnapshot } from '../fleet/snapshot'
import { addWork, nextWindowStart, RateBook, windowEnd, type QuietWindow } from './eta'
import { containerRows, longProcessRows, parsePs, raidReading, runnerRows, vmRows } from './linux-rows'
import type { Ask } from './powershell'
import { lastCount, parseEventLog, parseStatusJson, parseStepLog, type RawFile, type StepWords } from './status-file'
import type { CollectorSpec, Fact, JobRow, JobState, Machine, Reading } from './types'

export interface Ctx {
  now: number
  /** The host's clock and UTC offset at the last shell read. */
  hostNow: number
  offsetMin: number
  rates: RateBook
  /** Per-host memory between polls (raw CPU counters). */
  memory: Map<string, unknown>
  fleet?: () => FleetSnapshot
}

export interface Collector {
  /** Runs on every page request instead of once per poll: only for reads that stay on this PC. */
  live?: boolean
  stub?: boolean
  /** Shell read this collector needs. */
  ask?: (spec: CollectorSpec, key: string) => Ask
  read: (spec: CollectorSpec, ctx: Ctx, data: any, key: string) => Reading | Promise<Reading>
}

const s = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
const re = (v: unknown) => { try { return s(v) ? new RegExp(String(v), 'i') : undefined } catch { return undefined } }
const hm = (t: number, offsetMin: number) => new Date(t + offsetMin * 60_000).toISOString().slice(11, 16)
const windowOf = (v: unknown): QuietWindow | undefined => {
  const w = v as QuietWindow | undefined
  return w && s(w.from) && s(w.to) ? w : undefined
}
const homePath = (p: string) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p)
const since = (t: number | undefined, offsetMin: number) => (t ? ` since ${hm(t, offsetMin)}` : '')

// ─── Windows scheduled tasks ─────────────────────────────────────────────────

const RUNNING = 267009, NEVER_RUN = 267011

export function taskRow(t: any, readAt: number, services?: RegExp): JobRow {
  const result = typeof t.lastResult === 'number' ? t.lastResult : undefined
  const next = t.nextRun ?? undefined
  let state: JobState
  let detail = t.triggers === 0 ? 'No trigger: it runs on demand.' : ''
  if (t.state === 'Running') state = 'running'
  else if (t.state === 'Queued') state = 'waiting'
  else if (t.state === 'Disabled') { state = 'off'; detail = 'The task is disabled.' }
  else if (result === NEVER_RUN || !t.lastRun) { state = next ? 'scheduled' : 'idle'; detail = 'It has never run.' }
  else if (result === RUNNING) { state = 'stopped'; detail = 'Its last run ended without a result.' }
  else if (result) { state = 'failed'; detail = `Last result 0x${(result >>> 0).toString(16).toUpperCase()}.` }
  else if (result === undefined) { state = 'unknown'; detail = 'Its last result could not be read.' }
  else state = next ? 'scheduled' : 'done'
  return {
    id: `task:${t.name}`, name: t.name, kind: 'scheduled task', state, detail: detail || undefined, task: t.name,
    startedAt: state === 'running' ? t.lastRun ?? undefined : undefined, lastRunAt: t.lastRun ?? undefined, nextRunAt: next,
    service: services?.test(t.name) || undefined, readAt,
  }
}

// ─── Status files ────────────────────────────────────────────────────────────

/** Fills in speed, ETA, pauses and "no change" from the counts seen so far. */
export function measure(row: JobRow, ctx: Ctx, opts: { segment?: string; quiet?: QuietWindow; silentMin?: number }) {
  if (row.state !== 'running' && row.state !== 'paused') return
  const pausedUntil = opts.quiet ? windowEnd(ctx.hostNow, opts.quiet, ctx.offsetMin) : undefined
  if (pausedUntil !== undefined) {
    row.state = 'paused'
    row.detail = `Paused until ${hm(pausedUntil, ctx.offsetMin)} host time.` + (row.detail ? ` ${row.detail}` : '')
  }
  if (row.state === 'paused') { ctx.rates.pause(row.id, ctx.now); return }
  const inner = row.part ?? row.progress
  if (!inner) return
  const m = ctx.rates.add(row.id, `${opts.segment ?? ''}/${inner.total}`, inner.done, ctx.now)
  if (opts.silentMin && ctx.now - m.changedAt > opts.silentMin * 60_000) {
    row.state = 'silent'
    row.detail = `The count has not changed for ${Math.round((ctx.now - m.changedAt) / 60_000)} min.`
    return
  }
  if (!m.rate) { row.etaBasis = 'Measuring the speed.'; return }
  inner.rate = m.rate
  inner.etaAt = addWork(ctx.now, ((inner.total - inner.done) / m.rate) * 1000, opts.quiet, ctx.offsetMin)
  const span = m.spanMs >= 60_000 ? ` over the last ${Math.round(m.spanMs / 60_000)} min` : ''
  row.etaBasis = `Measured speed${span}` + (opts.quiet ? `, with the ${opts.quiet.from} to ${opts.quiet.to} pause left out` : '') + '.'
  if (row.part && row.progress) {
    const left = (row.progress.total - row.progress.done) * row.part.total - row.part.done
    row.progress.etaAt = addWork(ctx.now, (left / m.rate) * 1000, opts.quiet, ctx.offsetMin)
    row.etaBasis += ` The total ETA assumes the other parts also have ${row.part.total.toLocaleString('en-US')} ${row.part.unit ?? 'items'}.`
  }
}

interface TaskSeen { name: string; state: string; lastRun?: number | null; nextRun?: number | null }

/** One job can run under several one-off tasks: the one that runs now, else the one that ran last, speaks for it. */
export function pickTask(list: TaskSeen[]) {
  const ran = list.filter(t => t.lastRun).sort((a, b) => b.lastRun! - a.lastRun!)
  const task = list.find(t => t.state === 'Running') ?? ran[0]
  return { task, older: ran.filter(t => t !== task).map(t => t.name), next: list.filter(t => t !== task && !t.lastRun && t.state !== 'Disabled') }
}

export function stepLogRow(spec: CollectorSpec, d: any, ctx: Ctx, key: string): JobRow {
  const words = spec.words as StepWords
  if (!words || !s(words.start) || !s(words.end) || !s(words.fail) || !Array.isArray(words.steps)) throw new Error('step-log needs words: start, end, fail and steps.')
  const row: JobRow = { id: `log:${key}`, name: s(spec.name) ?? 'job', kind: s(spec.kind) ?? 'job', state: 'idle', readAt: ctx.now }
  if (!d.found) { row.detail = 'There is no status file yet.'; return row }
  const log = parseStepLog(String(d.text ?? ''), ctx.offsetMin, words)
  if (!log) { row.state = 'unknown'; row.detail = 'The status file has no line this view can read.'; row.updatedAt = d.mtime ?? undefined; return row }
  const { task, older } = pickTask((d.tasks ?? []) as TaskSeen[])
  Object.assign(row, { state: log.state, detail: log.detail, startedAt: log.startedAt, endedAt: log.endedAt, updatedAt: log.updatedAt, task: task?.name, olderTasks: older })
  if (!log.startedAt) return row
  const step = words.steps[log.step]
  row.progress = { done: log.step, total: words.steps.length, unit: 'steps' }
  if (log.state !== 'running') return row
  row.detail = `Now: ${step?.label ?? 'start'}. Last line: ${log.detail}`
  if (task?.state === 'Running' || !s(spec.taskMatch)) return row
  const quietMin = Math.round((ctx.hostNow - log.updatedAt) / 60_000)
  if (step?.gap && quietMin < (Number(spec.gapMinutes) || 20)) row.state = 'waiting'
  else if (quietMin >= 1) { row.state = 'stopped'; row.detail = `No task of this job runs, and the log has no end line. Last line: ${log.detail}` }
  return row
}

export function eventLogRow(spec: CollectorSpec, d: any, ctx: Ctx, key: string): JobRow {
  const row: JobRow = { id: `log:${key}`, name: s(spec.name) ?? 'job', kind: s(spec.kind) ?? 'job', state: 'idle', readAt: ctx.now }
  if (!d.found) { row.detail = 'There is no status file yet.'; return row }
  const seen = s(spec.taskMatch) ? pickTask((d.tasks ?? []) as TaskSeen[]) : undefined
  row.task = seen ? seen.task?.name : s(spec.task)
  row.olderTasks = seen?.older
  const span = Array.isArray(spec.parts) && spec.parts.length === 2 ? spec.parts.map(Number) as [number, number] : undefined
  const log = parseEventLog(String(d.text ?? ''), ctx.offsetMin, span)
  if (!log) { row.state = 'unknown'; row.detail = 'The status file has no line this view can read.'; row.updatedAt = d.mtime ?? undefined; return row }
  Object.assign(row, { state: log.state, detail: log.detail, startedAt: log.startedAt, endedAt: log.endedAt, updatedAt: log.updatedAt })
  // With the start of the log cut off, finished parts would be counted short.
  if (log.partsTotal) row.progress = { done: log.partsDone, total: log.partsTotal, unit: 'parts' }
  else if (d.cut) row.detail = [row.detail, 'Only the end of the log was read.'].filter(Boolean).join(' ')
  if ((log.state === 'running' || log.state === 'paused') && d.detail) {
    // The count log must belong to the part that runs now: its name carries the part number.
    const fileNo = /(\d+)\D*$/.exec(String(d.detail.name))
    const mine = log.currentPart === undefined || (fileNo && Number(fileNo[1]) === log.currentPart)
    const count = mine ? lastCount(String(d.detail.text), s(spec.countPattern)) : undefined
    const unit = s(spec.unit) ?? 'items'
    if (count && log.currentPart !== undefined) row.part = { ...count, unit, label: `part ${log.currentPart}` }
    else if (count && !row.progress) row.progress = { ...count, unit }
  }
  if (log.state === 'running' && log.currentPart !== undefined && !row.part) row.detail = `Part ${log.currentPart} has started; it has written no count yet.`
  if (log.state === 'waiting' && log.partsDone > 0) row.detail = `Between parts. ${log.detail ?? ''}`.trim()

  const t = seen ? (seen.task ? { found: true, ...seen.task } : { found: false }) : d.task
  if (log.state === 'paused' && t?.state !== 'Running') {
    if (seen?.next.length) row.detail += ` Ready to go on: task "${seen.next[0].name}"` + (seen.next[0].nextRun ? `, starts at ${hm(seen.next[0].nextRun, ctx.offsetMin)}.` : '.')
    measure(row, ctx, {})
    return row
  }
  if (t?.error) row.detail = [row.detail, 'Its scheduled task could not be checked.'].filter(Boolean).join(' ')
  else if (t) {
    const live = log.state === 'running' || log.state === 'waiting'
    if (live && (!t.found || (t.state !== 'Running' && t.state !== 'Queued'))) {
      row.state = 'stopped'
      row.detail = t.found ? 'Its scheduled task is not running, and the log has no end line.' : 'Its scheduled task is gone, and the log has no end line.'
      return row
    }
    if (!live && t.found && t.state === 'Running' && t.lastRun && (log.updatedAt ?? 0) < t.lastRun - 2000) {
      // The end line is from an older run.
      Object.assign(row, { state: 'running', startedAt: t.lastRun, endedAt: undefined, progress: undefined, detail: 'The task runs; it has written no line for this run yet.' })
      return row
    }
  }
  // A runner that has the window open between parts is paused too.
  if (row.state === 'waiting' && windowOf(spec.pausedIn) && windowEnd(ctx.hostNow, windowOf(spec.pausedIn)!, ctx.offsetMin) !== undefined) row.state = 'paused'
  measure(row, ctx, { segment: String(log.currentPart ?? ''), quiet: windowOf(spec.pausedIn), silentMin: typeof spec.silentMinutes === 'number' ? spec.silentMinutes : 45 })
  return row
}

// ─── Machine ─────────────────────────────────────────────────────────────────

export function machineOf(d: any, ctx: Ctx): Machine {
  const GB = 1024 ** 3
  const idle = Number(d.idle100ns), stamp = Number(d.stamp100ns)
  const before = ctx.memory.get('cpu') as { idle: number; stamp: number } | undefined
  let cpu: number | undefined
  // Raw counters differenced between two reads: the true average, with no sampling wait on the host.
  if (before && stamp > before.stamp) cpu = Math.round(Math.min(100, Math.max(0, 100 * (1 - (idle - before.idle) / (stamp - before.stamp)))))
  if (stamp > 0) ctx.memory.set('cpu', { idle, stamp })
  const g = s(d.gpu)?.split(/,\s*/)
  return {
    cpu, memTotalMB: Math.round(d.memTotalKB / 1024), memUsedMB: Math.round((d.memTotalKB - d.memFreeKB) / 1024), bootAt: d.bootAt ?? undefined,
    gpu: g && g.length >= 4 && Number.isFinite(Number(g[1])) ? { name: g[0], util: Number(g[1]), memUsedMB: Number(g[2]), memTotalMB: Number(g[3]), tempC: Math.round(Number(g[4])) || undefined } : undefined,
    drives: (d.drives ?? []).filter((x: any) => x.size > 0).map((x: any) => ({ name: x.name, label: x.label || undefined, freeGB: Math.round(x.free / GB), totalGB: Math.round(x.size / GB) })),
    readAt: ctx.now,
  }
}

// ─── Services ────────────────────────────────────────────────────────────────

async function getJson(url: string, init: RequestInit, who: string): Promise<any> {
  let r: Response
  try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'manual' }) } catch { throw new Error(`${who} does not answer.`) }
  if (!r.ok) throw new Error(`${who} answered ${r.status}.`)
  try { return await r.json() } catch { throw new Error(`${who} answered with something that is not JSON.`) }
}

const QUEUE_STATES: Record<string, JobState> = { READY: 'waiting', QUEUED: 'waiting', PENDING: 'waiting', RUNNING: 'running', STOPPING: 'running', FINISHED: 'done', DONE: 'done', CANCELLED: 'stopped', FAILED: 'failed' }

export function queueRows(queue: any[], name: string, ctx: Ctx, key: string): JobRow[] {
  return queue.map(j => {
    const row: JobRow = {
      id: `queue:${key}:${j.id}`, name: s(j.description) ?? `Job ${j.id}`, kind: `${name} job`, state: QUEUE_STATES[String(j.status).toUpperCase()] ?? 'unknown',
      detail: s(j.error) ?? (String(j.status).toUpperCase() === 'STOPPING' ? 'It is stopping.' : undefined),
      startedAt: j.startTime ? Date.parse(j.startTime) : undefined, readAt: ctx.now,
    }
    // The API gives a share (0 to 1), not a count; a negative one means it does not know.
    if (typeof j.progress === 'number' && j.progress >= 0 && row.state === 'running') {
      row.progress = { done: Math.round(j.progress * 1000) / 10, total: 100, unit: '%' }
      measure(row, ctx, {})
    }
    return row
  })
}

export function releaseReading(queue: any[], ctx: Ctx): Reading {
  const open = queue.filter(q => q.status === 'pending' || q.status === 'running')
  const last = queue.filter(q => q.finishedAt).sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))[0]
  const facts: Fact[] = [{ label: 'Release queue', value: open.length ? `${open.length} open` : 'empty' }]
  if (last) facts.push({ label: 'Last release run', value: `${last.label}: ${last.status}, ${new Date(last.finishedAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`, warn: last.status === 'failed' })
  return {
    facts,
    rows: open.map(q => ({
      id: `release:${q.id}`, name: q.label, kind: 'release', state: q.status === 'running' ? 'running' as const : 'waiting' as const,
      detail: [q.waitingFor && `Waiting: ${q.waitingFor}`, q.source && `From ${q.source}`].filter(Boolean).join('. ') || undefined,
      startedAt: q.startedAt ? Date.parse(q.startedAt) : undefined, readAt: ctx.now,
    })),
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const c = net.connect(port, '127.0.0.1')
    const end = (v: boolean) => { c.destroy(); resolve(v) }
    c.setTimeout(500, () => end(false)).once('connect', () => end(true)).once('error', () => end(false))
  })
}

function docker(args: string[]): Promise<{ out?: string; err?: string }> {
  return new Promise(resolve => {
    execFile('docker', args, { timeout: 15_000, windowsHide: true }, (e, stdout, stderr) => {
      resolve(e ? { err: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'ENOENT' : String(stderr || e.message) } : { out: stdout })
    })
  })
}

export function stackReading(r: { out?: string; err?: string }, ctx: Ctx): Reading {
  const label = 'Supabase stack'
  if (r.err === 'ENOENT') return { facts: [{ label, value: 'none (Docker is not installed)' }] }
  if (r.err !== undefined) {
    if (/cannot find the file|daemon running|cannot connect|connection refused/i.test(r.err)) return { facts: [{ label, value: 'none (Docker is not running)' }] }
    throw new Error('Docker did not answer.')
  }
  const names = (r.out ?? '').split(/\r?\n/).filter(Boolean)
  const projects = names.filter(n => n.startsWith('supabase_db_')).map(n => n.slice('supabase_db_'.length))
  const stacks = new Map<string, number>()
  for (const n of names) { const p = projects.find(x => n.endsWith('_' + x)) ?? '(no database container)'; stacks.set(p, (stacks.get(p) ?? 0) + 1) }
  return {
    facts: [{ label, value: stacks.size ? `${stacks.size} up` : 'none up', warn: stacks.size > 1 }],
    rows: [...stacks].map(([p, n]) => ({ id: `stack:${p}`, name: `Supabase stack ${p}`, kind: 'local stack', state: 'running' as const, detail: `${n} container${n > 1 ? 's' : ''}`, service: true, readAt: ctx.now })),
  }
}

// ─── Registry ────────────────────────────────────────────────────────────────

const notBuilt = (what: string): Collector => ({ stub: true, read: () => { throw new Error(`The ${what} collector is not built yet.`) } })

export const COLLECTORS: Record<string, Collector> = {
  /** Options: include, exclude, services (regular expressions on the task name). */
  'scheduled-tasks': {
    ask: (c, key) => ({ key, kind: 'tasks', include: s(c.include), exclude: s(c.exclude) }),
    read: (c, ctx, d) => ({ rows: (d as any[]).map(t => taskRow(t, ctx.now, re(c.services))) }),
  },
  /** A folder of JSON status files. Options: dir, pausedIn. */
  'status-dir': {
    ask: (c, key) => ({ key, kind: 'files', dir: s(c.dir) ?? '~/.agent-flow/progress' }),
    read: (c, ctx, d) => {
      const rows = ((d.files ?? []) as RawFile[]).map(f => parseStatusJson(f, ctx.now, ctx.hostNow)).filter((x): x is JobRow => !!x)
      for (const r of rows) measure(r, ctx, { quiet: windowOf(c.pausedIn) })
      return { rows }
    },
  },
  /** One event log. Options: name, path, detail (glob of count logs), countPattern, unit, task or taskMatch, parts, pausedIn, silentMinutes. */
  'event-log': {
    ask: (c, key) => {
      if (!s(c.path)) throw new Error('event-log needs a path.')
      return { key, kind: 'files', path: c.path, detail: s(c.detail), task: s(c.task), taskMatch: s(c.taskMatch) }
    },
    read: (c, ctx, d, key) => ({ rows: [eventLogRow(c, d, ctx, key)] }),
  },
  /** One log with its own words for its steps. Options: name, path, words, taskMatch, gapMinutes. */
  'step-log': {
    ask: (c, key) => {
      if (!s(c.path)) throw new Error('step-log needs a path.')
      return { key, kind: 'files', path: c.path, taskMatch: s(c.taskMatch) }
    },
    read: (c, ctx, d, key) => ({ rows: [stepLogRow(c, d, ctx, key)] }),
  },
  /** Whether programs run. Options: names (without .exe). */
  processes: {
    ask: (c, key) => ({ key, kind: 'processes', names: Array.isArray(c.names) ? c.names : [] }),
    read: (_c, ctx, d) => ({ facts: (d as any[]).map(p => ({ label: p.name, value: p.count ? `running${since(p.startedAt, ctx.offsetMin)}` : 'not running' })) }),
  },
  /** A daily window, and whether its program runs. Options: name, from, to, process. */
  window: {
    ask: (c, key) => ({ key, kind: 'processes', names: s(c.process) ? [c.process] : [] }),
    read: (c, ctx, d) => {
      const w = windowOf(c)
      if (!w) throw new Error('window needs from and to.')
      const end = windowEnd(ctx.hostNow, w, ctx.offsetMin)
      const facts: Fact[] = [{ label: s(c.name) ?? 'Window', value: end !== undefined ? `open now, until ${w.to}` : `closed now; ${w.from} to ${w.to} host time`, warn: end !== undefined }]
      const p = (d as any[])[0]
      if (p) facts.push({ label: `${p.name}.exe`, value: p.count ? `running${since(p.startedAt, ctx.offsetMin)}` : 'not running', warn: p.count > 0 })
      return { facts }
    },
  },
  machine: {
    ask: (_c, key) => ({ key, kind: 'machine' }),
    read: (_c, ctx, d) => ({ machine: machineOf(d, ctx) }),
  },
  /**
   * A server's own job queue over GraphQL. Options: name, url, query, field (the list in the answer),
   * keyFile, keyHeader. The key is read for each call and never kept or shown.
   */
  'graphql-queue': {
    read: async (c, ctx, _d, key) => {
      const name = s(c.name) ?? 'Server', query = s(c.query), field = s(c.field)
      if (!s(c.url) || !query || !field) throw new Error('graphql-queue needs a url, a query and a field.')
      if (!/^\s*(query\b|\{)/.test(query)) throw new Error('graphql-queue only runs queries, never mutations.')
      let secret = ''
      if (s(c.keyFile)) { try { secret = fs.readFileSync(homePath(String(c.keyFile)), 'utf8').trim() } catch { throw new Error(`The key file for ${name} could not be read.`) } }
      const d = await getJson(String(c.url), {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(secret ? { [s(c.keyHeader) ?? 'ApiKey']: secret } : {}) },
        body: JSON.stringify({ query }),
      }, name)
      if (!d?.data || typeof d.data !== 'object' || d.errors || !(field in d.data)) throw new Error(`${name} refused the query.`)
      const rows = queueRows(d.data[field] ?? [], name, ctx, key)
      return { rows, facts: [{ label: `${name} queue`, value: rows.length ? `${rows.length} job${rows.length > 1 ? 's' : ''}` : 'empty' }] }
    },
  },
  /** Options: url (default http://127.0.0.1:4317). Reads only. */
  'release-console': {
    read: async (c, ctx) => {
      const q = await getJson((s(c.url) ?? 'http://127.0.0.1:4317').replace(/\/+$/, '') + '/api/queue', {}, 'The release console')
      if (!Array.isArray(q)) throw new Error('The release console answered in an unknown shape.')
      return releaseReading(q, ctx)
    },
  },
  'supabase-stack': {
    read: async (_c, ctx) => stackReading(await docker(['ps', '--format', '{{.Names}}', '--filter', 'name=supabase_']), ctx),
  },
  /** Slots, running and waiting heavy jobs, from this server's own process sampler. */
  'heavy-queue': {
    live: true,
    read: (_c, ctx) => {
      const f = ctx.fleet?.()
      if (!f?.machine) throw new Error('The process sampler has no reading yet.')
      if (ctx.now - f.machine.at > 90_000) throw new Error('The process sampler has stopped.')
      const { running, waiting, limit, hold } = f.heavy
      const at = f.machine.at
      const outside = running.filter(j => !j.queued).length
      const facts: Fact[] = [{ label: 'Heavy-job slots', value: `${running.length} of ${limit} in use` + (outside ? ` (${outside} outside the queue)` : ''), warn: running.length > limit }]
      if (hold) facts.push({ label: 'Heavy queue', value: `on hold: ${hold.reason ?? 'no reason given'}`, warn: true })
      return {
        facts,
        rows: [
          ...running.map(j => ({
            id: `heavy:${j.key}`, name: j.kind, kind: j.queued ? 'heavy job' : 'heavy job, not queued', state: 'running' as const, chat: j.chatTitle,
            detail: `${j.cpu}% CPU, ${(j.memMB / 1024).toFixed(1)} GB RAM` + (j.gpu ? `, ${j.gpu}% GPU` : ''), startedAt: j.startedAt, readAt: at,
          })),
          ...waiting.map((t, i) => ({ id: `heavy:w-${t.id}`, name: t.kind, kind: 'heavy job', state: 'waiting' as const, chat: t.chat, detail: `Place ${i + 1} in the queue`, readAt: at })),
        ],
      }
    },
  },
  /** Options: count, sitePort, browserPort (the ports of lane 1). */
  'test-lanes': {
    live: true,
    read: async (c, ctx) => {
      const f = ctx.fleet?.()
      if (!f) throw new Error('The fleet view gave no lanes.')
      const held = f.heavy.lanes
      const site = Number(c.sitePort) || 0, browser = Number(c.browserPort) || 0
      const rows = await Promise.all(held.map(async l => {
        const a = site ? await portOpen(site + l.lane - 1) : undefined
        const b = browser ? await portOpen(browser + l.lane - 1) : undefined
        const ports = [a !== undefined && `site ${a ? 'up' : 'down'}`, b !== undefined && `browser ${b ? 'up' : 'down'}`].filter(Boolean).join(', ')
        return { id: `lane:${l.lane}`, name: `Test lane ${l.lane}`, kind: 'test lane', state: a || b ? 'running' as const : 'idle' as const, detail: `Held${ports ? '; ' + ports : ''}`, chat: l.chat, startedAt: Date.parse(l.claimedAt) || undefined, readAt: ctx.now }
      }))
      return { facts: [{ label: 'Test lanes', value: `${held.length} of ${Number(c.count) || 4} held` }], rows }
    },
  },
  // Linux hosts only (reach os linux).
  /** RAID arrays from /proc/mdstat: rebuild, resync and check progress, and degraded arrays. */
  raid: {
    ask: (_c, key) => ({ key, kind: 'mdstat' }),
    read: (_c, ctx, d) => raidReading(String(d), ctx.now),
  },
  /** Docker containers. Options: include, exclude (regular expressions on the name), sudo (true: ask with sudo -n). */
  containers: {
    ask: (c, key) => ({ key, kind: 'docker', sudo: c.sudo === true }),
    read: (c, ctx, d) => containerRows(String(d), c, ctx.now),
  },
  /** Virtual machines: virsh -r when the login may use it, else the QEMU processes. */
  vms: {
    ask: (_c, key) => ({ key, kind: 'vms' }),
    read: (_c, ctx, d) => vmRows(d, ctx.now),
  },
  /** Self-hosted CI runners and the jobs they run. Options: listener, worker (regular expressions on the command line). */
  'ci-runners': {
    ask: (_c, key) => ({ key, kind: 'ps' }),
    read: (c, ctx, d) => runnerRows(parsePs(String(d)), c, ctx.now),
  },
  /** Long processes. Options: names, exclude, minMinutes (30), minCpu (20), max (10), showArgs (false). */
  'long-processes': {
    ask: (_c, key) => ({ key, kind: 'ps' }),
    read: (c, ctx, d) => longProcessRows(parsePs(String(d)), c, ctx.now),
  },
  // Stub: docs/JOBS.md says what it needs.
  pihole: notBuilt('Pi-hole'),
}
