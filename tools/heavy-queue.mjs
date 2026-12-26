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
//   node heavy-queue.mjs history [count]           dead tickets that were cleared, newest first
//   node heavy-queue.mjs hold --reason "<text>"   no waiting job starts until resume
//   node heavy-queue.mjs resume                    clears the hold
//
// A ticket records its processes by pid + start time + image name, so a pid reused by
// another program after the job ended does not keep the ticket alive.
//
// Dead tickets clear themselves: run, claim and status move a ticket to the
// "cleared" folder once its job and its queue process are both proven gone. Nothing
// is deleted ("history" lists them), and a ticket that cannot be proven dead stays.
// A lock left by a crash is never removed. "release" is for your own ticket only.
//
// Tickets live in HEAVY_QUEUE_DIR (default ~/.agent-flow/heavy/tickets), one
// JSON file each. A ticket whose process has ended no longer counts. When the fleet
// view answers on FLEET_URL (default http://127.0.0.1:4321), heavy jobs it sees
// running outside the queue count against the limit too, so chats that do not
// use the queue still hold their place.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'

const DIR = process.env.HEAVY_QUEUE_DIR || path.join(os.homedir(), '.agent-flow', 'heavy')
const TICKETS = path.join(DIR, 'tickets')
const CLEARED = path.join(DIR, 'cleared')
const LOCK = path.join(DIR, 'lock')
const HOLD = path.join(DIR, 'hold.json')
const LIMIT = Number(process.env.HEAVY_LIMIT) || 2
const FLEET_URL = process.env.FLEET_URL ?? 'http://127.0.0.1:4321'
const POLL_MS = 5000

function fail(msg) { console.error(msg); process.exit(2) }

function alive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

// ─── Process identity ─────────────────────────────────────────────────────────
// A pid alone is not a process: Windows and POSIX reuse pids, so a ticket whose
// job ended can look alive when an unrelated program (a browser, say) gets the
// same pid. A ticket records pid + start time + image name when it is made, and
// a pid whose start time or image no longer matches counts as dead.

/** Windows: lines "pid|startTicksUtc|name" from Get-Process. */
export function parseWinProcs(text) {
  const out = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\|(\d*)\|(.*)$/)
    if (!m) continue
    const ticks = m[2] ? BigInt(m[2]) : null
    out.set(Number(m[1]), {
      start: m[2] || null,
      startMs: ticks === null ? null : Number((ticks - 621355968000000000n) / 10000n),
      image: m[3].trim().toLowerCase().replace(/\.exe$/, '') || null,
    })
  }
  return out
}

/** POSIX: lines from `ps -o pid= -o lstart= -o comm=`, e.g. "  123 Wed Dec 17 14:24:01 2026 node". */
export function parsePsProcs(text) {
  const out = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/)
    if (!m) continue
    const start = m[2].replace(/\s+/g, ' ')
    const ms = Date.parse(start)
    const image = m[3].trim().split('/').pop().toLowerCase()
    out.set(Number(m[1]), { start, startMs: Number.isFinite(ms) ? ms : null, image: image || null })
  }
  return out
}

const PROC_TTL_MS = 60000
const procCache = new Map() // pid -> { at, info }  (info null = not running)

/** Identity of each pid, or null when it is not running; undefined when it cannot be told (no query tool). */
function procInfo(pids) {
  const want = [...new Set(pids.filter(p => Number.isInteger(p) && p > 0))]
  const out = new Map()
  const fake = process.env.HEAVY_QUEUE_FAKE_PROCS // test hook: JSON { pid: {start, image} }
  if (fake) {
    const f = JSON.parse(fake)
    for (const p of want) out.set(p, f[p] ? { startMs: null, ...f[p] } : null)
    return out
  }
  const stale = want.filter(p => { const c = procCache.get(p); return !c || Date.now() - c.at > PROC_TTL_MS })
  if (stale.length) {
    let parsed = null
    try {
      if (process.platform === 'win32') {
        const ps = `Get-Process -Id ${stale.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { $s = ''; try { $s = $_.StartTime.ToUniversalTime().Ticks } catch {}; '{0}|{1}|{2}' -f $_.Id, $s, $_.ProcessName }`
        const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
        if (r.status === 0 || r.stdout) parsed = parseWinProcs(r.stdout)
      } else {
        const r = spawnSync('ps', ['-o', 'pid=', '-o', 'lstart=', '-o', 'comm=', '-p', stale.join(',')], { encoding: 'utf8', timeout: 15000, env: { ...process.env, LC_ALL: 'C' } })
        if (r.stdout !== undefined && !r.error) parsed = parsePsProcs(r.stdout)
      }
    } catch { parsed = null }
    if (parsed) for (const p of stale) procCache.set(p, { at: Date.now(), info: parsed.get(p) ?? null })
  }
  for (const p of want) { const c = procCache.get(p); out.set(p, c ? c.info : undefined) }
  return out
}

/** The identity to record for a pid now (null fields when they cannot be read). */
function identityOf(pid) {
  const info = procInfo([pid]).get(pid)
  return info ? { start: info.start ?? null, startMs: info.startMs ?? null, image: info.image ?? null } : null
}

/** Whether pid is still the process recorded in id. Old tickets without id fall back to the image rule given. */
function sameProcess(pid, id, info, legacyImage) {
  if (!alive(pid)) return false
  if (info === undefined) return true // no way to tell on this machine: pid alone
  if (info === null) return false
  if (id) {
    if (id.start && info.start && id.start !== info.start) return false
    if (id.image && info.image && id.image !== info.image) return false
    return true
  }
  return !legacyImage || !info.image || legacyImage.test(info.image)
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

/** Every ticket, each marked dead when its process has ended or its pid now belongs to another process. */
function readAllTickets() {
  fs.mkdirSync(TICKETS, { recursive: true })
  const all = []
  for (const f of fs.readdirSync(TICKETS)) {
    if (!f.endsWith('.json')) continue
    try { all.push(JSON.parse(fs.readFileSync(path.join(TICKETS, f), 'utf8'))) } catch { continue }
  }
  // A waiting ticket is owned by its waiting queue process (a node process); a running one by its job.
  const owners = all.map(t => (t.state === 'waiting' ? t.waiterPid : t.pid))
  const infos = procInfo(owners.filter(p => alive(p)))
  for (let i = 0; i < all.length; i++) {
    const t = all[i], pid = owners[i]
    const id = t.state === 'waiting' ? t.waiterId : t.pidId
    t.dead = !sameProcess(pid, id, infos.get(pid), t.state === 'waiting' ? /^node/ : null)
  }
  return all.sort((a, b) => a.queuedAt - b.queuedAt)
}

/** Whether a process is certainly over. Doubt (no identity to compare, or a failed query) means no. */
function provenGone(pid, id) {
  if (!alive(pid)) return true
  procCache.delete(pid)
  const info = procInfo([pid]).get(pid)
  if (!info || !id) return false
  return !!(id.start && info.start && id.start !== info.start) || !!(id.image && info.image && id.image !== info.image)
}

/** Move dead tickets to the cleared folder. Call it inside the lock. A failure leaves the ticket for next time. */
function clearDead(all) {
  for (const t of all) {
    if (!t.dead) continue
    try {
      // The queue process outlives its job for a moment, to drop the ticket itself.
      if (!provenGone(t.waiterPid, t.waiterId)) continue
      if (t.pid !== t.waiterPid && !provenGone(t.pid, t.pidId)) continue
      fs.mkdirSync(CLEARED, { recursive: true })
      fs.renameSync(path.join(TICKETS, t.id + '.json'), path.join(CLEARED, `${Date.now()}-${t.id}.json`))
      t.cleared = true
    } catch {}
  }
}

/** Cleared tickets, newest first. */
function readCleared() {
  let files = []
  try { files = fs.readdirSync(CLEARED) } catch {}
  const out = []
  for (const f of files) {
    const m = f.match(/^(\d+)-.*\.json$/)
    if (!m) continue
    try { out.push({ ...JSON.parse(fs.readFileSync(path.join(CLEARED, f), 'utf8')), clearedAt: Number(m[1]) }) } catch {}
  }
  return out.sort((a, b) => b.clearedAt - a.clearedAt)
}

const fate = t => (t.state === 'waiting' ? 'NEVER STARTED' : 'ended without releasing')

/** Live tickets only. */
function readTickets() {
  return readAllTickets().filter(t => !t.dead)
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

/** The hold flag, or null: while it is set no waiting job starts, even with a free slot. */
function readHold() {
  try { return JSON.parse(fs.readFileSync(HOLD, 'utf8')) } catch { return null }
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
    // While held, the view reports the queue as full in "unqueued" so older queue
    // versions also wait; the real count is in "unqueuedActual".
    return Number(d.unqueuedActual ?? d.unqueued) || 0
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
      const hold = readHold()
      if (hold) {
        if (!said || Date.now() % 60000 < POLL_MS) {
          console.error(`heavy-queue: the queue is on hold (${hold.reason || 'no reason given'}); waiting, place ${place + 1} of ${waiting.length} kept.`)
          said = true
        }
        return false
      }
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
    waiterPid: process.pid, waiterId: identityOf(process.pid), pid, queuedAt: Date.now(),
  }
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
const [cmd, ...restArgv] = isMain ? process.argv.slice(2) : ['__imported']
const o = args(restArgv)

if (cmd === 'run') {
  if (!o.rest.length) fail('Give the command after --: heavy-queue.mjs run --chat "<chat>" --kind "<kind>" -- <command>')
  const ticket = newTicket(o, process.pid)
  await withLockOrFail(async () => { writeTicket(ticket); clearDead(readAllTickets()) })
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
  ticket.pidId = identityOf(child.pid)
  writeTicket(ticket)
  child.on('exit', (code, sig) => { drop(); process.exit(code ?? (sig ? 1 : 0)) })
  child.on('error', e => { drop(); fail('heavy-queue: could not start the command: ' + e.message) })
} else if (cmd === 'claim') {
  const pid = Number(o.pid)
  if (!pid) fail('Give the running job\'s process id: heavy-queue.mjs claim --chat "<chat>" --kind "<kind>" --pid <pid>')
  if (!alive(pid)) fail(`heavy-queue: no process ${pid} is running; nothing to claim.`)
  const id = await withLockOrFail(async () => {
    const every = readAllTickets()
    clearDead(every)
    const all = every.filter(t => !t.dead)
    const same = all.find(t => t.state === 'running' && t.pid === pid)
    if (same) return same.id // already registered: claim is safe to repeat
    const ticket = newTicket(o, pid)
    ticket.pidId = identityOf(pid)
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
} else if (cmd === 'hold') {
  const hold = { reason: o.reason || o.rest.join(' ') || 'no reason given', at: new Date().toISOString() }
  fs.mkdirSync(DIR, { recursive: true })
  fs.writeFileSync(HOLD + '.tmp', JSON.stringify(hold, null, 2))
  fs.renameSync(HOLD + '.tmp', HOLD)
  console.log(`queue on hold since ${hold.at}: ${hold.reason}. Running jobs go on; no waiting job starts until: heavy-queue.mjs resume`)
} else if (cmd === 'resume') {
  // Clears only the flag that "hold" wrote; no ticket is touched.
  if (!readHold()) console.log('the queue was not on hold')
  else { fs.unlinkSync(HOLD); console.log('queue resumed: waiting jobs start in order as slots free') }
} else if (cmd === 'status') {
  const hold = readHold()
  if (hold) console.log(`HOLD since ${hold.at}: ${hold.reason} (no waiting job starts until resume)`)
  const all = await withLockOrFail(async () => { const a = readAllTickets(); clearDead(a); return a })
  const outside = await unqueuedRunning()
  const live = all.filter(t => !t.dead)
  console.log(`limit ${LIMIT}; ${live.filter(t => t.state === 'running').length} queued job(s) running, ${outside} heavy job(s) outside the queue`)
  for (const t of all) console.log(`${(t.dead ? 'dead' : t.state).padEnd(8)} ${t.id}  ${t.kind}  ${t.chat}  ${Math.round((Date.now() - (t.startedAt || t.queuedAt)) / 60000)} min  ${t.cmd.slice(0, 80)}${t.dead ? '  (its process ended; it holds no slot' + (t.cleared ? '; cleared to history' : '') + ')' : ''}`)
  const lost = readCleared().filter(t => t.state === 'waiting' && Date.now() - t.clearedAt < 24 * 3600000)
  if (lost.length) console.log(`${lost.length} job(s) cleared in the last 24 h NEVER STARTED; see: heavy-queue.mjs history`)
} else if (cmd === 'history') {
  const list = readCleared().slice(0, Number(o.rest[0]) || 20)
  if (!list.length) console.log('no cleared tickets')
  for (const t of list) console.log(`${new Date(t.clearedAt).toLocaleString()}  ${t.id}  ${fate(t)}  ${t.kind}  ${t.chat}  ${t.cmd}`)
} else if (cmd !== '__imported') {
  fail('Usage: heavy-queue.mjs run|claim|release|status|history|hold|resume (see the top of the file)')
}
