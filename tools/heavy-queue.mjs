#!/usr/bin/env node
// Heavy-job queue: at most HEAVY_LIMIT (default 2) heavy jobs at once across
// every chat on the PC, first come first served.
//
//   node heavy-queue.mjs run --chat "<chat>" --kind "next build" -- <command> [args...]
//       Wait for a slot, run the command, give the slot back when it ends.
//       Exits with the command's exit code.
//   node heavy-queue.mjs claim --chat "<chat>" --kind "<kind>" --pid <pid>
//       Register a heavy job that is ALREADY running (started some other way) as
//       queued. It never waits: the job is running either way, so it moves from
//       "outside the queue" to "queued", even if that puts the count over the
//       limit for a while. Prints the ticket id. The slot frees itself when <pid>
//       ends, or with: node heavy-queue.mjs release <id>. Only "run" waits.
//   node heavy-queue.mjs status
//
// It removes nothing it did not create: a job drops only its own ticket and lock.
// Tickets whose process has ended are skipped, not deleted; "release" is for
// your own ticket only.
//
// Tickets live in HEAVY_QUEUE_DIR (default ~/.agent-flow/heavy/tickets), one
// JSON file each. A ticket whose process has ended no longer counts. When the fleet
// view answers on FLEET_URL (default http://127.0.0.1:4321), heavy jobs it sees
// running outside the queue count against the limit too, so chats that do not
// use the queue still hold their place.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const DIR = process.env.HEAVY_QUEUE_DIR || path.join(os.homedir(), '.agent-flow', 'heavy')
const TICKETS = path.join(DIR, 'tickets')
const LOCK = path.join(DIR, 'lock')
const LIMIT = Number(process.env.HEAVY_LIMIT) || 2
const FLEET_URL = process.env.FLEET_URL ?? 'http://127.0.0.1:4321'
const POLL_MS = 5000

function fail(msg) { console.error(msg); process.exit(2) }

function alive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

// On Windows, mkdir on a folder another process is removing at that moment gives
// EPERM, and a rename or read racing another process can give EBUSY or EACCES.
// All of these pass in milliseconds, so they mean "try again", like EEXIST.
const TRANSIENT = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES'])
const LOCK_WAIT_MS = Number(process.env.HEAVY_QUEUE_LOCK_WAIT_MS) || 30000

// Test hook: HEAVY_QUEUE_FAULTS="mkdir:EPERM,rename:EBUSY" makes the next mkdir/rename
// calls fail with those codes, in order. Unset in normal use.
const faults = (process.env.HEAVY_QUEUE_FAULTS || '').split(',').filter(Boolean).map(s => s.split(':'))
function maybeFault(op) {
  const i = faults.findIndex(([o]) => o === op)
  if (i < 0) return
  const [, code] = faults.splice(i, 1)[0]
  const e = new Error(`${code}: injected ${op} fault`); e.code = code; throw e
}

class LockTimeout extends Error {}

async function withLock(fn) {
  fs.mkdirSync(DIR, { recursive: true })
  const until = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try { maybeFault('mkdir'); fs.mkdirSync(LOCK); break } catch (e) {
      if (!TRANSIENT.has(e.code)) throw e
      // Never removes a lock it did not take: a lock left by a crash needs the owner's approval to remove.
      if (Date.now() > until) throw new LockTimeout('heavy-queue: the queue lock has been held for over ' + Math.round(LOCK_WAIT_MS / 1000) + ' s: ' + LOCK + '\nIf no heavy-queue process is running, a crash left it behind. Ask the owner before removing that folder.')
      await sleep(50 + Math.random() * 100)
    }
  }
  try { return await fn() } finally { try { fs.rmdirSync(LOCK) } catch {} }
}

/** withLock for one-off commands: a lock that never frees ends the command with the message. */
async function withLockOrFail(fn) {
  try { return await withLock(fn) } catch (e) { if (e instanceof LockTimeout) fail(e.message); throw e }
}

function readTickets() {
  fs.mkdirSync(TICKETS, { recursive: true })
  const out = []
  for (const f of fs.readdirSync(TICKETS)) {
    if (!f.endsWith('.json')) continue
    const file = path.join(TICKETS, f)
    let t
    try { t = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { continue }
    // A waiting ticket is owned by the waiting queue process; a running one by the job.
    const owner = t.state === 'waiting' ? t.waiterPid : t.pid
    if (!alive(owner)) continue // its process has ended; skipped, never deleted (the owner clears old tickets)
    out.push(t)
  }
  return out.sort((a, b) => a.queuedAt - b.queuedAt)
}

function writeTicket(t) {
  fs.mkdirSync(TICKETS, { recursive: true })
  const file = path.join(TICKETS, t.id + '.json')
  fs.writeFileSync(file + '.tmp', JSON.stringify(t, null, 2))
  // A reader holding the ticket open makes the rename fail briefly on Windows.
  for (let i = 0; ; i++) {
    try { maybeFault('rename'); fs.renameSync(file + '.tmp', file); return } catch (e) {
      if (!TRANSIENT.has(e.code) || i >= 50) throw e
      const until = Date.now() + 20 + i * 10
      while (Date.now() < until) { /* short sync back-off: writeTicket is called inside the lock */ }
    }
  }
}

/** Heavy jobs the fleet view sees running that hold no ticket. 0 when the view is not running. */
async function unqueuedRunning() {
  if (!FLEET_URL) return 0
  try {
    const ctl = new AbortController()
    const to = setTimeout(() => ctl.abort(), 3000)
    const r = await fetch(FLEET_URL + '/fleet/heavy.json', { signal: ctl.signal })
    clearTimeout(to)
    const d = await r.json()
    return Number(d.unqueued) || 0
  } catch { return 0 }
}

async function waitForSlot(ticket) {
  let said = false
  for (;;) {
    const outside = await unqueuedRunning()
    let go = false
    try { go = await withLock(async () => {
      const all = readTickets()
      const running = all.filter(t => t.state === 'running').length
      const waiting = all.filter(t => t.state === 'waiting')
      const place = waiting.findIndex(t => t.id === ticket.id)
      const free = LIMIT - running - outside
      if (place >= 0 && place < free) {
        ticket.state = 'running'
        ticket.startedAt = Date.now()
        writeTicket(ticket)
        return true
      }
      if (!said || Date.now() % 60000 < POLL_MS) {
        console.error(`heavy-queue: waiting for a slot (${running} queued job(s) + ${outside} outside the queue running, limit ${LIMIT}; place ${place + 1} of ${waiting.length}).`)
        said = true
      }
      return false
    }) } catch (e) {
      // Keep waiting (and keep the place in the queue): never exit over a busy or racing lock.
      if (!(e instanceof LockTimeout) && !TRANSIENT.has(e.code)) throw e
      console.error('heavy-queue: ' + (e instanceof LockTimeout ? 'the queue lock is held for a long time' : e.code + ' on the queue folder') + '; still waiting, place kept.')
    }
    if (go) return
    await sleep(POLL_MS)
  }
}

function args(argv) {
  const o = { rest: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { o.rest = argv.slice(i + 1); break }
    if (a.startsWith('--')) o[a.slice(2)] = argv[++i]
    else o.rest.push(a)
  }
  return o
}

function newTicket(o, pid) {
  if (!o.chat) fail('Name the chat: --chat "<chat title or local_ id>"')
  return {
    id: crypto.randomUUID().slice(0, 8), chat: o.chat, kind: o.kind || 'heavy job',
    cmd: (o.rest.join(' ') || o.kind || '').slice(0, 300), state: 'waiting',
    waiterPid: process.pid, pid, queuedAt: Date.now(),
  }
}

const [cmd, ...restArgv] = process.argv.slice(2)
const o = args(restArgv)

if (cmd === 'run') {
  if (!o.rest.length) fail('Give the command after --: heavy-queue.mjs run --chat "<chat>" --kind "<kind>" -- <command>')
  const ticket = newTicket(o, process.pid)
  await withLockOrFail(async () => writeTicket(ticket))
  const drop = () => { try { fs.unlinkSync(path.join(TICKETS, ticket.id + '.json')) } catch {} }
  process.on('SIGINT', () => { drop(); process.exit(130) })
  process.on('SIGTERM', () => { drop(); process.exit(143) })
  await waitForSlot(ticket)
  console.error(`heavy-queue: slot taken (ticket ${ticket.id}); running: ${o.rest.join(' ')}`)
  // On Windows the shell is needed for .cmd tools (pnpm, npx); quote each argument for it.
  const quote = a => (/[\s"&|<>^()]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a)
  const child = process.platform === 'win32'
    ? spawn(o.rest.map(quote).join(' '), { stdio: 'inherit', shell: true })
    : spawn(o.rest[0], o.rest.slice(1), { stdio: 'inherit' })
  ticket.pid = child.pid
  writeTicket(ticket)
  child.on('exit', (code, sig) => { drop(); process.exit(code ?? (sig ? 1 : 0)) })
  child.on('error', e => { drop(); fail('heavy-queue: could not start the command: ' + e.message) })
} else if (cmd === 'claim') {
  const pid = Number(o.pid)
  if (!pid) fail('Give the running job\'s process id: heavy-queue.mjs claim --chat "<chat>" --kind "<kind>" --pid <pid>')
  if (!alive(pid)) fail(`heavy-queue: no process ${pid} is running; nothing to claim.`)
  const id = await withLockOrFail(async () => {
    const all = readTickets()
    const same = all.find(t => t.state === 'running' && t.pid === pid)
    if (same) return same.id // already registered: claim is safe to repeat
    const ticket = newTicket(o, pid)
    ticket.state = 'running'
    ticket.startedAt = Date.now()
    writeTicket(ticket)
    const running = all.filter(t => t.state === 'running').length + 1
    if (running > LIMIT) console.error(`heavy-queue: registered; ${running} queued jobs now run against a limit of ${LIMIT} (new "run" jobs wait until it drops).`)
    return ticket.id
  })
  console.log(id)
} else if (cmd === 'release') {
  const id = o.rest[0]
  if (!id) fail('Give the ticket id: heavy-queue.mjs release <id>')
  try { fs.unlinkSync(path.join(TICKETS, id + '.json')); console.log('released ' + id) } catch { console.log('no ticket ' + id) }
} else if (cmd === 'status') {
  const all = await withLockOrFail(async () => readTickets())
  const outside = await unqueuedRunning()
  console.log(`limit ${LIMIT}; ${all.filter(t => t.state === 'running').length} queued job(s) running, ${outside} heavy job(s) outside the queue`)
  for (const t of all) console.log(`${t.state.padEnd(8)} ${t.id}  ${t.kind}  ${t.chat}  ${Math.round((Date.now() - (t.startedAt || t.queuedAt)) / 60000)} min  ${t.cmd.slice(0, 80)}`)
} else {
  fail('Usage: heavy-queue.mjs run|claim|release|status (see the top of the file)')
}
