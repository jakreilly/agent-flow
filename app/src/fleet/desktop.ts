/**
 * Reads the Claude desktop app's own records of its Code chats (read-only):
 *   <desktopDir>/claude-code-sessions/<account>/<org>/local_<id>.json  one per chat
 *   <desktopDir>/claude-code-sessions/<account>/<org>/archived-sessions.idx
 *   <desktopDir>/claude_desktop_config.json  sidebar sections and which chat is in which
 *
 * These are internal files of the desktop app, not a published format. Every
 * field is read defensively; a field that is missing just leaves that part of
 * the view empty.
 */
import * as fs from 'fs'
import * as path from 'path'

export interface DesktopChat {
  id: string
  title: string
  cwd: string
  model?: string
  effort?: string
  createdAt?: number
  lastActivityAt?: number
  turnOpenAt?: number
  lastTurnEdgeAt?: number
  cliSessionIds: string[]
  parentId?: string
  sideName?: string
  starred: boolean
  awaitingPerson: boolean
  completedTurns?: number
}

export interface DesktopSection {
  id: string
  name: string
  order: number
}

export interface DesktopState {
  chats: DesktopChat[]
  sections: DesktopSection[]
  /** chat id -> section id, as the sidebar files it. */
  assignments: Map<string, string>
  sessionsDir?: string
}

interface CacheEntry { mtimeMs: number; chat: DesktopChat | null }
const fileCache = new Map<string, CacheEntry>()

/** The <account>/<org> folder that holds the most chats. */
function findSessionsDir(desktopDir: string): string | undefined {
  const root = path.join(desktopDir, 'claude-code-sessions')
  let best: { dir: string; n: number } | undefined
  let accounts: string[] = []
  try { accounts = fs.readdirSync(root) } catch { return undefined }
  for (const a of accounts) {
    let orgs: string[] = []
    try { orgs = fs.readdirSync(path.join(root, a)) } catch { continue }
    for (const o of orgs) {
      const dir = path.join(root, a, o)
      let n = 0
      try { n = fs.readdirSync(dir).filter(f => f.startsWith('local_') && f.endsWith('.json')).length } catch { continue }
      if (!best || n > best.n) best = { dir, n }
    }
  }
  return best?.dir
}

function readArchived(dir: string): Set<string> {
  try {
    const idx = JSON.parse(fs.readFileSync(path.join(dir, 'archived-sessions.idx'), 'utf8'))
    return new Set(Array.isArray(idx.archived) ? idx.archived : [])
  } catch { return new Set() }
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function parseChat(raw: Record<string, unknown>): DesktopChat | null {
  if (typeof raw.sessionId !== 'string' || raw.isArchived === true) return null
  const spawned = raw.spawnedFrom as { sessionId?: string; name?: string } | undefined
  const cli = new Set<string>()
  for (const k of ['cliSessionId', 'lastAssistantCliSessionId']) {
    if (typeof raw[k] === 'string') cli.add(raw[k] as string)
  }
  return {
    id: raw.sessionId,
    title: typeof raw.title === 'string' ? raw.title : '(untitled)',
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    model: typeof raw.model === 'string' ? raw.model : undefined,
    effort: typeof raw.effort === 'string' ? raw.effort : undefined,
    createdAt: num(raw.createdAt),
    lastActivityAt: num(raw.lastActivityAt),
    turnOpenAt: num(raw.turnOpenAt),
    lastTurnEdgeAt: num(raw.lastTurnEdgeAt),
    cliSessionIds: [...cli],
    parentId: typeof spawned?.sessionId === 'string' ? spawned.sessionId : undefined,
    sideName: typeof spawned?.name === 'string' ? spawned.name : undefined,
    starred: raw.isStarred === true,
    awaitingPerson: raw.interruptedAwaitingPerson != null,
    completedTurns: num(raw.completedTurns),
  }
}

function readSidebar(desktopDir: string, scope: string | undefined) {
  const sections: DesktopSection[] = []
  const assignments = new Map<string, string>()
  let cfg: Record<string, any>
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'claude_desktop_config.json'), 'utf8'))
  } catch { return { sections, assignments } }
  const prefs = cfg?.preferences?.epitaxyPrefs ?? {}
  const pick = (bag: Record<string, any> | undefined) => {
    if (!bag || typeof bag !== 'object') return undefined
    if (scope && bag[scope]) return bag[scope]
    return Object.values(bag)[0]
  }
  const secs = pick(prefs['dframe-code-sections'])?.sections
  if (Array.isArray(secs)) {
    for (const s of secs) {
      if (s && typeof s.id === 'string' && typeof s.name === 'string' && s.name.trim()) {
        sections.push({ id: s.id, name: s.name, order: typeof s.order === 'number' ? s.order : 999 })
      }
    }
  }
  const groups = pick(prefs['dframe-group-scopes'])
  if (Array.isArray(groups?.groups)) {
    for (const g of groups.groups) {
      if (g && typeof g.id === 'string' && typeof g.name === 'string' && g.name.trim() && !sections.some(s => s.id === g.id)) {
        sections.push({ id: g.id, name: g.name, order: 999 })
      }
    }
  }
  const asg = groups?.assignments
  if (asg && typeof asg === 'object') {
    for (const [k, v] of Object.entries(asg)) {
      if (typeof v === 'string') assignments.set(k.replace(/^code:/, ''), v)
    }
  }
  sections.sort((a, b) => a.order - b.order)
  return { sections, assignments }
}

export function readDesktop(desktopDir: string): DesktopState {
  const dir = findSessionsDir(desktopDir)
  if (!dir) return { chats: [], sections: [], assignments: new Map() }
  const archived = readArchived(dir)
  const chats: DesktopChat[] = []
  let files: string[] = []
  try { files = fs.readdirSync(dir) } catch { /* empty */ }
  for (const f of files) {
    if (!f.startsWith('local_') || !f.endsWith('.json')) continue
    const id = f.slice(0, -5)
    if (archived.has(id)) continue
    const full = path.join(dir, f)
    let mtimeMs: number
    try { mtimeMs = fs.statSync(full).mtimeMs } catch { continue }
    const cached = fileCache.get(full)
    if (cached && cached.mtimeMs === mtimeMs) {
      if (cached.chat) chats.push(cached.chat)
      continue
    }
    let chat: DesktopChat | null = null
    try { chat = parseChat(JSON.parse(fs.readFileSync(full, 'utf8'))) } catch { /* mid-write; next tick */ }
    fileCache.set(full, { mtimeMs, chat })
    if (chat) chats.push(chat)
  }
  const parts = dir.split(path.sep)
  const scope = parts.slice(-2).join('/')
  const { sections, assignments } = readSidebar(desktopDir, scope)
  return { chats, sections, assignments, sessionsDir: dir }
}
