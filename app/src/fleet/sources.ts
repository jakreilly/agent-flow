/**
 * Small read-only file sources for the fleet view: section boards, owner
 * decision cards, test-lane claims, heavy-job queue tickets and progress
 * status files. Every reader returns an empty result when its folder is not
 * configured or not there.
 */
import * as fs from 'fs'
import * as path from 'path'
import type { LogWatch } from './config'
import { parseTime } from '../jobs/status-file'

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T } catch { return undefined }
}

function listJson(dir: string | undefined): string[] {
  if (!dir) return []
  try { return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => path.join(dir, f)) } catch { return [] }
}

// ─── Section boards ──────────────────────────────────────────────────────────

export interface Board {
  file: string
  slug: string
  sectionName?: string
  sectionId?: string
  orchestratorId?: string
  /** Number of items under "Open owner decisions" (numbered lines). */
  openDecisions: number
  updatedAt: number
}

/** Boards name their section as "Section: Name (`cg-...`)" and the orchestrator chat by its local_ id. */
export function readBoards(dir: string | undefined): Board[] {
  if (!dir) return []
  let files: string[] = []
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.md') && f.toLowerCase() !== 'readme.md') } catch { return [] }
  const boards: Board[] = []
  for (const f of files) {
    const file = path.join(dir, f)
    let text = ''
    let updatedAt = 0
    try { text = fs.readFileSync(file, 'utf8'); updatedAt = fs.statSync(file).mtimeMs } catch { continue }
    const head = text.slice(0, 4000)
    // Boards are hand-written in several shapes; take the first section id, and the
    // chat id on the "Orchestrator:" line if there is one.
    const sec = head.match(/Section:\s*([^(`\n.]+?)\s*\(`?(cg-[0-9a-f-]+)`?\)/i)
    const anyCg = head.match(/\b(cg-[0-9a-f]{8}-[0-9a-f-]+)/i)
    const orch = head.match(/Orchestrator:[^\n]*?\b(local_[0-9a-f]{8}-[0-9a-f-]+)/i)
    let openDecisions = 0
    const dec = text.match(/##\s*Open owner decisions\s*\n([\s\S]*?)(\n##\s|$)/i)
    if (dec) openDecisions = (dec[1].match(/^\s*\d+\.\s/gm) || []).length
    boards.push({
      file, slug: f.slice(0, -3), sectionName: sec?.[1]?.trim(), sectionId: sec?.[2] ?? anyCg?.[1],
      orchestratorId: orch?.[1], openDecisions, updatedAt,
    })
  }
  return boards
}

// ─── Owner decision cards ────────────────────────────────────────────────────

export interface DecisionCard { id: string; title: string; question?: string; ownerChat?: string; section?: string }

export function readDecisions(dir: string | undefined, answersFile: string | undefined): DecisionCard[] {
  const answered = new Map<string, unknown>()
  if (answersFile) {
    try {
      for (const line of fs.readFileSync(answersFile, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try { const a = JSON.parse(line); if (typeof a.id === 'string') answered.set(a.id, a.choice) } catch { /* skip */ }
      }
    } catch { /* no answers yet */ }
  }
  const cards: DecisionCard[] = []
  for (const file of listJson(dir)) {
    const c = readJson<Record<string, unknown>>(file)
    if (!c || typeof c.id !== 'string') continue
    if (c.status && c.status !== 'open') continue
    const choice = answered.get(c.id)
    if (choice !== undefined && choice !== null) continue
    const owner = typeof c.owner === 'string' ? c.owner.match(/local_[0-9a-f]+/)?.[0] : undefined
    cards.push({
      id: c.id, title: typeof c.title === 'string' ? c.title : c.id,
      question: typeof c.question === 'string' ? c.question : undefined,
      ownerChat: owner, section: typeof c.section === 'string' ? c.section : undefined,
    })
  }
  return cards
}

// ─── Test lanes (lane-<n>.json) ───────────────────────────────────────────────────

export interface LaneClaim { lane: number; chat: string; claimedAt: string }

export function readLanes(dir: string | undefined): LaneClaim[] {
  return listJson(dir).map(f => readJson<LaneClaim>(f)).filter((l): l is LaneClaim => !!l && typeof l.lane === 'number')
}

// ─── Heavy-job queue tickets (tools/heavy-queue.mjs) ─────────────────────────

export interface HeavyTicket {
  id: string
  chat: string
  kind: string
  cmd: string
  state: 'waiting' | 'running'
  pid?: number
  /** Identity of the job process when the ticket was made (start time, image), to tell a reused pid apart. */
  pidId?: ProcIdentity | null
  waiterPid?: number
  waiterId?: ProcIdentity | null
  queuedAt: number
  startedAt?: number
}

export interface ProcIdentity { start?: string | null; startMs?: number | null; image?: string | null }

export function readTickets(dir: string): HeavyTicket[] {
  return listJson(path.join(dir, 'tickets')).map(f => readJson<HeavyTicket>(f)).filter((t): t is HeavyTicket => !!t && typeof t.id === 'string')
}

// ─── Progress (tools/progress-report.mjs and log tails) ──────────────────────

export interface Progress {
  name: string
  chat?: string
  done: number
  total: number
  unit?: string
  item?: string
  /** Units per second over the last minute, when known. */
  rate?: number
  etaAt?: number
  updatedAt: number
  state?: string
  source: 'status' | 'log'
}

interface StatusFile {
  name?: string; chat?: string; done?: number; total?: number; unit?: string
  item?: string; rate60?: number; state?: string; updatedAt?: number | string
}

/** History of done counts per job, to work out a rate when the reporter gives none. */
const history = new Map<string, Array<{ at: number; done: number }>>()

function withEta(p: Progress): Progress {
  const h = history.get(p.name) ?? []
  if (!h.length || h[h.length - 1].done !== p.done) h.push({ at: p.updatedAt, done: p.done })
  while (h.length > 2 && p.updatedAt - h[0].at > 10 * 60_000) h.shift()
  history.set(p.name, h)
  let rate = p.rate
  if (!rate && h.length >= 2) {
    const a = h[0], b = h[h.length - 1]
    if (b.at > a.at && b.done > a.done) rate = (b.done - a.done) / ((b.at - a.at) / 1000)
  }
  const left = Math.max(0, p.total - p.done)
  return { ...p, rate, etaAt: rate && rate > 0 ? Date.now() + (left / rate) * 1000 : undefined }
}

export function readProgress(dir: string, logs: LogWatch[]): Progress[] {
  const out: Progress[] = []
  for (const file of listJson(dir)) {
    const s = readJson<StatusFile>(file)
    if (!s || typeof s.done !== 'number' || typeof s.total !== 'number') continue
    let updatedAt = parseTime(s.updatedAt) ?? 0
    if (!updatedAt) { try { updatedAt = fs.statSync(file).mtimeMs } catch { /* */ } }
    if (Date.now() - updatedAt > 6 * 3600_000) continue // long finished
    out.push(withEta({
      name: s.name || path.basename(file, '.json'), chat: s.chat, done: s.done, total: s.total,
      unit: s.unit, item: s.item, rate: s.rate60, updatedAt, state: s.state, source: 'status',
    }))
  }
  for (const w of logs) {
    let text = ''
    let updatedAt = 0
    try {
      const fd = fs.openSync(w.path, 'r')
      const size = fs.fstatSync(fd).size
      const len = Math.min(size, 8192)
      const buf = Buffer.alloc(len)
      fs.readSync(fd, buf, 0, len, size - len)
      fs.closeSync(fd)
      text = buf.toString('utf8')
      updatedAt = fs.statSync(w.path).mtimeMs
    } catch { continue }
    // Last "done/total" or "done of total" pair in the tail.
    const re = /(\d[\d,]*)\s*(?:\/|of)\s*(\d[\d,]*)/g
    let m: RegExpExecArray | null
    let last: RegExpExecArray | null = null
    while ((m = re.exec(text))) last = m
    if (!last) continue
    const done = Number(last[1].replace(/,/g, '')), total = Number(last[2].replace(/,/g, ''))
    if (!(total > 0) || done > total) continue
    const lastLine = text.trim().split('\n').pop() ?? ''
    out.push(withEta({ name: w.name, chat: w.chat, done, total, updatedAt, item: lastLine.slice(0, 160), source: 'log' }))
  }
  return out
}
