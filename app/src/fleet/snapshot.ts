/**
 * Builds one fleet snapshot: every open chat with its section, parent and
 * children, its state, what its processes use, the heavy jobs and their queue,
 * job progress and the owner's open decisions. Read-only.
 */
import * as fs from 'fs'
import * as path from 'path'
import type { FleetConfig } from './config'
import { readDesktop } from './desktop'
import { findTranscript, readTranscript, transcriptRanCommand } from './transcript'
import type { MachineSample, ProcSample } from './sampler'
import {
  readBoards, readDecisions, readLanes, readTickets, readProgress,
  type DecisionCard, type HeavyTicket, type LaneClaim, type Progress,
  type ProcIdentity,
} from './sources'

export type ChatState = 'waiting' | 'working' | 'job' | 'idle' | 'closed'

export interface ChatJob { pid: number; name: string; cmd: string; cpu: number; gpu: number; memMB: number; startedAt?: number; via?: 'process' | 'command' }

export interface FleetChat {
  id: string
  title: string
  section?: string
  sectionId?: string
  parentId?: string
  children: string[]
  isOrchestrator: boolean
  state: ChatState
  /** Why it is in that state, in a few words. */
  detail: string
  ownerQuestion?: string
  model?: string
  effort?: string
  lastActivityAt?: number
  turnStartedAt?: number
  lastTool?: string
  cpu: number
  memMB: number
  gpu: number
  jobs: ChatJob[]
  progress: Progress[]
}

export interface HeavyJob {
  key: string
  kind: string
  pid: number
  chatId?: string
  chatTitle?: string
  /** How the chat was found: its process tree, or (when the chat's CLI has since exited) its transcript holding this exact command. */
  chatVia?: 'process' | 'command'
  cmd: string
  cpu: number
  gpu: number
  memMB: number
  startedAt?: number
  /** Whether it went through the heavy-job queue (has a running ticket). */
  queued: boolean
}

export interface FleetSnapshot {
  at: number
  mode: string
  machine?: Omit<MachineSample, 'procs'> & { procCount: number }
  sections: Array<{ id: string; name: string; orchestratorId?: string; board?: string; boardDecisions: number }>
  chats: FleetChat[]
  heavy: { limit: number; running: HeavyJob[]; waiting: HeavyTicket[]; lanes: LaneClaim[]; hold?: { reason?: string; at?: string } | null }
  top: Array<{ pid: number; name: string; cpu: number; gpu: number; memMB: number; chatId?: string; chatTitle?: string; cmd: string }>
  decisions: { url?: string; open: DecisionCard[] }
  progress: Progress[]
  notes: string[]
}

/** Processes that only wrap another command; never counted as the heavy job themselves. */
const WRAPPERS = /^(bash|sh|cmd|conhost|powershell|pwsh|grep|rg|timeout|claude|git|ssh|tail|head|cat|find|sleep|OpenConsole|WindowsTerminal)(\.exe)?$/i

/** A process that only wraps another command: never counted as the heavy job itself.
 *  The queue helper is one: its own command line carries the job's command and --kind. */
const isWrapper = (p: ProcSample) => WRAPPERS.test(p.name) || /heavy-queue\.mjs/i.test(p.cmd)

const heavySeen = new Map<number, number>() // pid -> consecutive samples above the CPU bar
let heavySeenAt = 0 // the sample the streaks were last advanced for
/** Jobs whose chat CLI has exited, matched to a chat by command text: "pid:start" -> chat id ('' = none found) and when it was looked up. */
const orphanCache = new Map<string, { chat: string; at: number }>()

/** The distinctive part of a command line: the arguments after the program, up to the first backslash or quote. */
function commandNeedle(cmd: string): string | undefined {
  const m = cmd.match(/^\s*(?:"[^"]+"|\S+)\s+(.*)$/)
  const args = (m?.[1] ?? '').split(/[\\"]/)[0].trim().slice(0, 100)
  return args.length >= 20 ? args : undefined
}

export function buildSnapshot(cfg: FleetConfig, sample: MachineSample | undefined): FleetSnapshot {
  const notes: string[] = []
  const desk = readDesktop(cfg.desktopDir)
  if (!desk.sessionsDir) notes.push(`No Claude desktop session records under ${cfg.desktopDir}.`)
  const boards = readBoards(cfg.boardsDir)
  const sectionName = new Map(desk.sections.map(s => [s.id, s.name]))

  // ── Processes: attribute every process to the chat whose CLI started it ──
  const procs = sample?.procs ?? []
  const byPid = new Map<number, ProcSample>(procs.map(p => [p.pid, p]))
  const cliToChat = new Map<string, string>()
  for (const c of desk.chats) for (const s of c.cliSessionIds) cliToChat.set(s, c.id)
  const chatOfPid = new Map<number, string>()
  const ownerOf = (p: ProcSample): string | undefined => {
    const seen: number[] = []
    let cur: ProcSample | undefined = p
    for (let i = 0; cur && i < 30; i++) {
      const known = chatOfPid.get(cur.pid)
      if (known !== undefined) { for (const s of seen) chatOfPid.set(s, known); return known || undefined }
      seen.push(cur.pid)
      if (cur.isCli && cur.cliSession && cliToChat.has(cur.cliSession)) {
        const id = cliToChat.get(cur.cliSession)!
        for (const s of seen) chatOfPid.set(s, id)
        return id
      }
      if (cur.ppid === cur.pid) break
      cur = byPid.get(cur.ppid)
    }
    for (const s of seen) chatOfPid.set(s, '')
    return undefined
  }
  const liveChats = new Set<string>()
  const usage = new Map<string, { cpu: number; memMB: number; gpu: number; jobs: ChatJob[] }>()
  for (const p of procs) {
    const chat = ownerOf(p)
    if (!chat) continue
    if (p.isCli) liveChats.add(chat)
    const u = usage.get(chat) ?? { cpu: 0, memMB: 0, gpu: 0, jobs: [] }
    u.cpu += p.cpu; u.memMB += p.memMB; u.gpu += p.gpu
    usage.set(chat, u)
  }
  // A job is the first real program under a Bash-tool shell (python, node, ffmpeg...),
  // with its whole subtree's use rolled up.
  const kids = new Map<number, ProcSample[]>()
  for (const p of procs) { const a = kids.get(p.ppid) ?? []; a.push(p); kids.set(p.ppid, a) }
  const subtree = (root: ProcSample) => {
    let cpu = 0, gpu = 0, memMB = 0
    const stack = [root.pid]
    const seen = new Set<number>()
    while (stack.length) {
      const pid = stack.pop()!
      if (seen.has(pid)) continue
      seen.add(pid)
      const p = byPid.get(pid)
      if (p) { cpu += p.cpu; gpu += p.gpu; memMB += p.memMB }
      for (const k of kids.get(pid) ?? []) if (k.pid !== pid) stack.push(k.pid)
    }
    return { cpu, gpu, memMB }
  }
  const jobRoots: ProcSample[] = []
  for (const p of procs) {
    if (isWrapper(p) || p.isCli) continue
    const parent = byPid.get(p.ppid)
    if (!parent) continue
    // Walk up through wrappers; the job root is a non-wrapper whose nearest non-wrapper ancestor is the CLI.
    let up: ProcSample | undefined = parent
    let underShell = false
    for (let i = 0; up && i < 10 && isWrapper(up) && !up.isCli; i++) {
      if (up.isToolShell) underShell = true
      up = byPid.get(up.ppid)
    }
    // up === undefined: the shell outlived the chat CLI that started it (the job still runs).
    if (underShell && (up?.isCli || up === undefined)) jobRoots.push(p)
  }
  // A job whose chat CLI has exited: find the chat whose transcript holds the same command.
  const transcriptOf = new Map<string, string | undefined>()
  const orphanChatOf = (p: ProcSample): string | undefined => {
    const key = `${p.pid}:${p.startedAt ?? 0}`
    const hit = orphanCache.get(key)
    if (hit && (hit.chat || Date.now() - hit.at < 5 * 60_000)) return hit.chat || undefined
    const needle = commandNeedle(p.cmd)
    let found = ''
    if (needle) {
      for (const c of desk.chats) {
        if (!transcriptOf.has(c.id)) transcriptOf.set(c.id, findTranscript(cfg.projectsDir, c.cliSessionIds))
        const file = transcriptOf.get(c.id)
        if (!file) continue
        try {
          // Only a chat active since the job started can have run it.
          if (p.startedAt && fs.statSync(file).mtimeMs < p.startedAt) continue
          if (transcriptRanCommand(file, needle)) { found = c.id; break }
        } catch { /* gone */ }
      }
    }
    orphanCache.set(key, { chat: found, at: Date.now() })
    return found || undefined
  }
  const viaOf = new Map<number, 'process' | 'command'>()
  const chatOfJob = (p: ProcSample): string | undefined => {
    const byTree = ownerOf(p)
    if (byTree) { viaOf.set(p.pid, 'process'); return byTree }
    const byText = orphanChatOf(p)
    if (byText) viaOf.set(p.pid, 'command')
    return byText
  }
  for (const r of jobRoots) {
    const chat = chatOfJob(r)
    if (!chat) continue
    const t = subtree(r)
    const u = usage.get(chat) ?? { cpu: 0, memMB: 0, gpu: 0, jobs: [] }
    if (viaOf.get(r.pid) === 'command') { u.cpu += t.cpu; u.memMB += t.memMB; u.gpu += t.gpu } // not counted through the tree
    u.jobs.push({ pid: r.pid, name: r.name, cmd: r.cmd, cpu: round(t.cpu), gpu: round(t.gpu), memMB: t.memMB, startedAt: r.startedAt ?? undefined, via: viaOf.get(r.pid) })
    usage.set(chat, u)
  }

  // ── Heavy jobs: by command pattern, or by sustained CPU ──
  const patterns = cfg.heavyPatterns.map(h => ({ kind: h.kind, re: safeRe(h.match) })).filter(h => h.re)
  // A ticket counts only while its process is the one it recorded: a pid reused by
  // another program after the job ended (start time or image differs) is not the job.
  const sameProc = (pid: number | undefined, id: ProcIdentity | null | undefined) => {
    if (!pid) return false
    const p = byPid.get(pid)
    if (!sample) return true // no process list yet: cannot tell
    if (!p) return false
    if (id?.startMs && p.startedAt && Math.abs(p.startedAt - id.startMs) > 2000) return false
    if (id?.image && p.name && p.name.toLowerCase().replace(/\.exe$/, '') !== id.image) return false
    return true
  }
  const tickets = readTickets(cfg.heavyDir).filter(tk => tk.state === 'running' ? sameProc(tk.pid, tk.pidId) : sameProc(tk.waiterPid, tk.waiterId))
  const running: HeavyJob[] = []
  const counted = new Set<number>()
  const rootSet = new Set(jobRoots)
  const candidates = [...jobRoots, ...procs.filter(p => !rootSet.has(p) && !isWrapper(p) && !p.isCli)]
  // CPU streaks advance once per sample, not once per snapshot (pages and the queue poll more often).
  const newSample = !!sample && sample.at !== heavySeenAt
  if (sample) heavySeenAt = sample.at
  // A ticket belongs to a job when its pid is the job, inside it, or around it.
  const related = (pid: number, tkPid: number) => isDescendantOrSelf(pid, tkPid, byPid) || isDescendantOrSelf(tkPid, pid, byPid)
  const ticketOf = (pid: number) => tickets.find(tk => tk.state === 'running' && tk.pid !== undefined && related(pid, tk.pid))
  // The job a heavy process belongs to: its ticket, else its nearest chat job root, else itself.
  const rootOf = (p: ProcSample): ProcSample => {
    let cur: ProcSample | undefined = p
    for (let i = 0; cur && i < 20; i++) { if (rootSet.has(cur)) return cur; cur = byPid.get(cur.ppid) }
    return p
  }
  const groups = new Map<string, HeavyJob>()
  for (const p of candidates) {
    if (counted.has(p.pid)) continue
    const hit = patterns.find(h => h.re!.test(p.cmd))
    const t = subtree(p)
    const hot = t.cpu >= cfg.heavyCpuPercent
    if (newSample) heavySeen.set(p.pid, hot ? (heavySeen.get(p.pid) ?? 0) + 1 : 0)
    if (!hit && (heavySeen.get(p.pid) ?? 0) < 2) continue
    if (!hit && !rootSet.has(p)) continue // only chat jobs count by load; other programs show under "top"
    // Skip if an ancestor is already a heavy job.
    let anc = byPid.get(p.ppid), nested = false
    for (let i = 0; anc && i < 20; i++) { if (counted.has(anc.pid)) { nested = true; break } anc = byPid.get(anc.ppid) }
    if (nested) continue
    counted.add(p.pid)
    // One entry per job: workers of one job, or a launcher and its child, share a ticket or a job root.
    const jobRoot = rootOf(p)
    const tk = ticketOf(p.pid) ?? ticketOf(jobRoot.pid)
    // A ticket around the job (the queue's cmd.exe) becomes the root, so the whole job rolls up under it.
    const root = tk && tk.pid !== undefined && byPid.has(tk.pid) && isDescendantOrSelf(jobRoot.pid, tk.pid, byPid) ? byPid.get(tk.pid)! : jobRoot
    const key = tk ? `t-${tk.id}` : `p-${root.pid}`
    if (groups.has(key)) continue
    const whole = root === p ? t : subtree(root)
    const chatId = rootSet.has(root) ? chatOfJob(root) : ownerOf(root)
    const entry: HeavyJob = {
      key, kind: hit?.kind ?? 'high CPU', pid: root.pid, chatId,
      chatTitle: chatId ? desk.chats.find(c => c.id === chatId)?.title : undefined,
      chatVia: chatId ? (viaOf.get(root.pid) ?? 'process') : undefined,
      cmd: root.cmd || p.cmd, cpu: round(whole.cpu), gpu: round(whole.gpu), memMB: whole.memMB, startedAt: root.startedAt ?? p.startedAt ?? undefined,
      queued: !!tk,
    }
    groups.set(key, entry)
    running.push(entry)
  }
  // A job found before its parent (a venv launcher and its real python, say) is one job:
  // keep the outermost, with the child's figures rolled into it by subtree().
  for (let i = running.length - 1; i >= 0; i--) {
    let anc = byPid.get(byPid.get(running[i].pid)?.ppid ?? -1)
    for (let k = 0; anc && k < 20; k++) {
      if (counted.has(anc.pid) && anc.pid !== running[i].pid) { running.splice(i, 1); break }
      anc = byPid.get(anc.ppid)
    }
  }
  for (const pid of [...heavySeen.keys()]) if (!byPid.has(pid)) heavySeen.delete(pid)
  // Running tickets whose process is not detected as heavy still hold a slot.
  for (const tk of tickets) {
    if (tk.state !== 'running') continue
    if (groups.has(`t-${tk.id}`)) continue
    if (tk.pid !== undefined && byPid.size && !byPid.has(tk.pid)) continue // ended
    running.push({ key: `t-${tk.id}`, kind: tk.kind, pid: tk.pid ?? 0, chatTitle: tk.chat, cmd: tk.cmd, cpu: 0, gpu: 0, memMB: 0, startedAt: tk.startedAt, queued: true })
  }

  // ── Progress ──
  const progress = readProgress(cfg.progressDir, cfg.logWatches)

  // ── Chats ──
  const children = new Map<string, string[]>()
  for (const c of desk.chats) if (c.parentId) { const a = children.get(c.parentId) ?? []; a.push(c.id); children.set(c.parentId, a) }
  const sectionOf = (id: string): string | undefined => {
    let cur: string | undefined = id
    for (let i = 0; cur && i < 10; i++) {
      const s = desk.assignments.get(cur)
      if (s) return s
      cur = desk.chats.find(c => c.id === cur)?.parentId
    }
    return undefined
  }
  // The orchestrator of a section: the board's chat id when that chat is in the
  // section, else the section's chat titled "... orchestrator" or "... master".
  const orchestrators = new Set<string>()
  const sectionOrch = new Map<string, string>()
  for (const s of desk.sections) {
    const inSec = desk.chats.filter(c => desk.assignments.get(c.id) === s.id)
    const b = boards.find(x => x.sectionId === s.id)
    const pick = (b?.orchestratorId && inSec.find(c => c.id === b.orchestratorId))
      || inSec.filter(c => /\b(orchestrator|master)\b/i.test(c.title)).sort((x, y) => (y.lastActivityAt ?? 0) - (x.lastActivityAt ?? 0))[0]
    if (pick) { orchestrators.add(pick.id); sectionOrch.set(s.id, pick.id) }
  }
  const now = Date.now()
  const chats: FleetChat[] = desk.chats.map(c => {
    const tr = readTranscript(findTranscript(cfg.projectsDir, c.cliSessionIds))
    const u = usage.get(c.id) ?? { cpu: 0, memMB: 0, gpu: 0, jobs: [] }
    const recent = (tr.mtimeMs ?? 0) > now - 10 * 60_000
    let state: ChatState
    let detail: string
    if (tr.ownerQuestion || c.awaitingPerson) {
      state = 'waiting'
      detail = tr.waitKind === 'question' ? 'asked you a question' : tr.waitKind === 'decision' ? 'needs your decision' : 'waiting for you'
    } else if (!tr.turnEnded && recent) {
      state = 'working'
      detail = tr.lastTool ? `running ${tr.lastTool}` : 'thinking'
    } else if (u.jobs.length) {
      state = 'job'
      detail = `waiting on ${u.jobs.length} background job${u.jobs.length > 1 ? 's' : ''}`
    } else if (liveChats.has(c.id) || !sample) {
      state = 'idle'
      detail = 'turn ended'
    } else {
      state = 'closed'
      detail = 'not running'
    }
    const secId = sectionOf(c.id)
    return {
      id: c.id, title: c.title, sectionId: secId, section: secId ? sectionName.get(secId) : undefined,
      parentId: c.parentId, children: children.get(c.id) ?? [], isOrchestrator: orchestrators.has(c.id),
      state, detail, ownerQuestion: tr.ownerQuestion, model: c.model, effort: c.effort,
      lastActivityAt: Math.max(c.lastActivityAt ?? 0, tr.mtimeMs ?? 0) || undefined,
      turnStartedAt: state === 'working' ? c.turnOpenAt : undefined, lastTool: tr.lastTool,
      cpu: round(u.cpu), memMB: u.memMB, gpu: round(u.gpu), jobs: u.jobs,
      progress: progress.filter(p => p.chat === c.id),
    }
  })

  // ── Top processes overall ──
  const titleOf = new Map(desk.chats.map(c => [c.id, c.title]))
  const top = [...procs].sort((a, b) => (b.cpu + b.gpu) - (a.cpu + a.gpu)).slice(0, 15).map(p => {
    const chatId = ownerOf(p)
    return { pid: p.pid, name: p.name, cpu: p.cpu, gpu: p.gpu, memMB: p.memMB, chatId, chatTitle: chatId ? titleOf.get(chatId) : undefined, cmd: p.cmd }
  })

  const sections = desk.sections.map(s => {
    const b = boards.find(x => x.sectionId === s.id)
    return { id: s.id, name: s.name, orchestratorId: sectionOrch.get(s.id), board: b?.file, boardDecisions: b?.openDecisions ?? 0 }
  })
  if (!sample) notes.push('Process sampler has no reading yet; CPU, RAM and GPU fill in after the first sample.')

  let machine: FleetSnapshot['machine']
  if (sample) { const { procs: list, ...rest } = sample; machine = { ...rest, procCount: list.length } }
  return {
    at: now, mode: cfg.mode, machine, sections, chats,
    heavy: { limit: cfg.heavyLimit, running, waiting: tickets.filter(t => t.state === 'waiting').sort((a, b) => a.queuedAt - b.queuedAt), lanes: readLanes(cfg.lanesDir), hold: readHold(cfg.heavyDir) },
    top, decisions: { url: cfg.decisionsUrl, open: readDecisions(cfg.decisionsDir, cfg.decisionsAnswers) },
    progress, notes,
  }
}

/** The queue's hold flag (tools/heavy-queue.mjs hold), or null. */
function readHold(dir: string): { reason?: string; at?: string } | null {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'hold.json'), 'utf8')) } catch { return null }
}

function round(n: number) { return Math.round(n * 10) / 10 }

function safeRe(s: string): RegExp | undefined {
  try { return new RegExp(s, 'i') } catch { return undefined }
}

function isDescendantOrSelf(pid: number, ancestor: number, byPid: Map<number, ProcSample>): boolean {
  let cur = byPid.get(pid)
  for (let i = 0; cur && i < 30; i++) {
    if (cur.pid === ancestor) return true
    if (cur.ppid === cur.pid) break
    cur = byPid.get(cur.ppid)
  }
  return pid === ancestor
}

export function fileExists(p: string | undefined): boolean {
  if (!p) return false
  try { fs.accessSync(p); return true } catch { return false }
}
