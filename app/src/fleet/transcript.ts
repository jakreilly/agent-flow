/**
 * Reads the tail of a chat's CLI transcript (~/.claude/projects/<dir>/<cli id>.jsonl)
 * to tell whether its turn is open, ended, or stopped on a question for the owner.
 * Only the last TAIL_BYTES of the file are read.
 */
import * as fs from 'fs'
import * as path from 'path'

const TAIL_BYTES = 96 * 1024
const INDEX_TTL_MS = 60_000

export interface TranscriptState {
  path?: string
  mtimeMs?: number
  /** True when the last entries show the turn finished (stop hook, end_turn, turn duration). */
  turnEnded: boolean
  /** A question the chat is waiting on the owner for, if any. */
  ownerQuestion?: string
  /** Why the chat is waiting: an open AskUserQuestion, or a blocked wrap-up box. */
  waitKind?: 'question' | 'decision' | 'permission'
  /** Last tool the chat called, for the "doing now" column. */
  lastTool?: string
}

let index = new Map<string, string>()
let indexedAt = 0
/** Ids looked for and not found since the last rebuild: they do not trigger another scan until the TTL ends. */
let misses = new Set<string>()

function rebuildIndex(projectsDir: string) {
  const next = new Map<string, string>()
  let dirs: string[] = []
  try { dirs = fs.readdirSync(projectsDir) } catch { /* none */ }
  for (const d of dirs) {
    let files: string[] = []
    try { files = fs.readdirSync(path.join(projectsDir, d)) } catch { continue }
    for (const f of files) {
      if (f.endsWith('.jsonl')) next.set(f.slice(0, -6), path.join(projectsDir, d, f))
    }
  }
  index = next
  indexedAt = Date.now()
  misses = new Set()
}

export function findTranscript(projectsDir: string, cliIds: string[]): string | undefined {
  if (Date.now() - indexedAt > INDEX_TTL_MS) rebuildIndex(projectsDir)
  let best: { p: string; m: number } | undefined
  for (const id of cliIds) {
    let p = index.get(id)
    if (!p && !misses.has(id)) { rebuildIndex(projectsDir); p = index.get(id) }
    if (!p) { misses.add(id); continue }
    try {
      const m = fs.statSync(p).mtimeMs
      if (!best || m > best.m) best = { p, m }
    } catch { /* gone */ }
  }
  return best?.p
}

function readTail(file: string): string[] {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    const lines = buf.toString('utf8').split('\n')
    if (start > 0) lines.shift() // first line is cut
    return lines.filter(l => l.trim())
  } finally { fs.closeSync(fd) }
}

interface Block { type?: string; name?: string; id?: string; tool_use_id?: string; input?: any; text?: string }

const cache = new Map<string, { mtimeMs: number; state: TranscriptState }>()

export function readTranscript(file: string | undefined): TranscriptState {
  if (!file) return { turnEnded: true }
  let mtimeMs = 0
  try { mtimeMs = fs.statSync(file).mtimeMs } catch { return { turnEnded: true } }
  const hit = cache.get(file)
  if (hit && hit.mtimeMs === mtimeMs) return hit.state

  const entries: any[] = []
  for (const l of readTail(file)) { try { entries.push(JSON.parse(l)) } catch { /* partial */ } }

  const answered = new Set<string>()
  let lastUserText = -1
  entries.forEach((e, i) => {
    const c = e?.message?.content
    if (e?.type === 'user' && Array.isArray(c)) {
      for (const b of c as Block[]) if (b.type === 'tool_result' && b.tool_use_id) answered.add(b.tool_use_id)
      if ((c as Block[]).some(b => b.type === 'text')) lastUserText = i
    } else if (e?.type === 'user' && typeof c === 'string') {
      lastUserText = i
    }
  })

  const state: TranscriptState = { path: file, mtimeMs, turnEnded: false }
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e?.type === 'system' && /stop_hook_summary|turn_duration/.test(e.subtype ?? '')) { state.turnEnded = true; break }
    if (e?.type === 'assistant') {
      if (e.message?.stop_reason === 'end_turn') state.turnEnded = true
      break
    }
    if (e?.type === 'user') break
  }

  // Walk back over the assistant blocks for the newest tool call and any open question.
  outer: for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e?.type !== 'assistant' || !Array.isArray(e.message?.content)) continue
    for (const b of [...e.message.content].reverse() as Block[]) {
      if (b.type !== 'tool_use' || !b.name) continue
      if (!state.lastTool) state.lastTool = b.name.split('__').pop()
      if (b.name === 'AskUserQuestion' && b.id && !answered.has(b.id) && i > lastUserText) {
        const q = b.input?.questions?.[0]?.question
        state.ownerQuestion = typeof q === 'string' ? q : 'A question is open'
        state.waitKind = 'question'
        break outer
      }
      if (/wrap_up$/.test(b.name) && b.input?.ask && i > lastUserText) {
        state.ownerQuestion = String(b.input.ask)
        state.waitKind = 'decision'
        break outer
      }
    }
    if (state.lastTool && i < entries.length - 40) break
  }

  cache.set(file, { mtimeMs, state })
  return state
}


const SEARCH_BYTES = 8 * 1024 * 1024

/**
 * True when the chat itself ran a Bash command containing the text, in the last
 * SEARCH_BYTES of its transcript. Mentions in tool output (a process listing,
 * say) do not count.
 */
export function transcriptRanCommand(file: string, text: string): boolean {
  const needle = Buffer.from(JSON.stringify(text).slice(1, -1))
  const fd = fs.openSync(file, 'r')
  let buf: Buffer
  try {
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - SEARCH_BYTES)
    buf = Buffer.alloc(size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
  } finally { fs.closeSync(fd) }
  let at = buf.indexOf(needle)
  while (at >= 0) {
    const from = buf.lastIndexOf(10, at) + 1
    let to = buf.indexOf(10, at)
    if (to < 0) to = buf.length
    try {
      const e = JSON.parse(buf.subarray(from, to).toString('utf8'))
      if (e?.type === 'assistant' && Array.isArray(e.message?.content)) {
        for (const b of e.message.content) {
          if (b?.type === 'tool_use' && typeof b.input?.command === 'string' && b.input.command.includes(text)) return true
        }
      }
    } catch { /* cut line at the start of the window */ }
    at = buf.indexOf(needle, to)
  }
  return false
}
