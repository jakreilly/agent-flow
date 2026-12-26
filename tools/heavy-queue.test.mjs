import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const QUEUE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'heavy-queue.mjs')

function queue(env, args) {
  return new Promise(resolve => {
    const started = Date.now()
    execFile(process.execPath, [QUEUE, ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code ?? 1 : 0, stdout: stdout.trim(), stderr, ms: Date.now() - started }))
  })
}

/** A stand-in for a heavy job that is already running. */
function job(ms) {
  const p = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' })
  return p
}

/** A fake fleet view reporting how many heavy jobs run outside the queue. */
async function fleet(unqueued) {
  const srv = http.createServer((req, res) => { res.end(JSON.stringify({ limit: 2, queued: 0, unqueued })) })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() }
}

function env(extra = {}) {
  return { HEAVY_QUEUE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'hq-test-')), HEAVY_LIMIT: '2', FLEET_URL: '', ...extra }
}

function tickets(e) {
  const dir = path.join(e.HEAVY_QUEUE_DIR, 'tickets')
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : []
}

test('claim registers an already running job at once, even with every slot taken', async () => {
  const f = await fleet(2) // the limit is already full of jobs outside the queue
  const e = env({ FLEET_URL: f.url })
  const j = job(20000)
  try {
    const r = await queue(e, ['claim', '--chat', 'wrong-matches', '--kind', 'face matching', '--pid', String(j.pid)])
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.ms < 4000, `claim took ${r.ms} ms`)
    const [t, ...rest] = tickets(e)
    assert.equal(rest.length, 0)
    assert.equal(t.id, r.stdout)
    assert.equal(t.state, 'running')
    assert.equal(t.pid, j.pid)
  } finally { j.kill(); f.close() }
})

test('claiming the same job twice keeps one ticket', async () => {
  const e = env()
  const j = job(20000)
  try {
    const a = await queue(e, ['claim', '--chat', 'c', '--kind', 'benchmark', '--pid', String(j.pid)])
    const b = await queue(e, ['claim', '--chat', 'c', '--kind', 'benchmark', '--pid', String(j.pid)])
    assert.equal(a.stdout, b.stdout)
    assert.equal(tickets(e).length, 1)
  } finally { j.kill() }
})

test('claim needs the pid of a running process', async () => {
  const e = env()
  assert.notEqual((await queue(e, ['claim', '--chat', 'c', '--kind', 'k'])).code, 0)
  const j = job(1)
  await new Promise(r => j.on('exit', r))
  assert.notEqual((await queue(e, ['claim', '--chat', 'c', '--kind', 'k', '--pid', String(j.pid)])).code, 0)
  assert.equal(tickets(e).length, 0)
})

test('run waits behind a claimed job and starts when it ends', async () => {
  const e = env({ HEAVY_LIMIT: '1' })
  const j = job(3000)
  const c = await queue(e, ['claim', '--chat', 'a', '--kind', 'k', '--pid', String(j.pid)])
  assert.equal(c.code, 0, c.stderr)
  const r = await queue(e, ['run', '--chat', 'b', '--kind', 'k', '--', process.execPath, '-e', 'process.exit(0)'])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stderr, /waiting for a slot/)
  assert.ok(r.ms >= 2000, `run did not wait (${r.ms} ms)`)
})

test('a busy or racing lock folder (EPERM, EBUSY, EACCES) is retried, not fatal', async () => {
  const e = env({ HEAVY_QUEUE_FAULTS: 'mkdir:EPERM,mkdir:EPERM,mkdir:EBUSY,mkdir:EACCES,mkdir:EPERM,rename:EBUSY,rename:EPERM' })
  const r = await queue(e, ['run', '--chat', 'c', '--kind', 'k', '--', process.execPath, '-e', 'process.exit(0)'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(fs.existsSync(path.join(e.HEAVY_QUEUE_DIR, 'lock')), false)
})

test('claim survives a racing ticket rename', async () => {
  const e = env({ HEAVY_QUEUE_FAULTS: 'rename:EBUSY,rename:EACCES' })
  const j = job(20000)
  try {
    const r = await queue(e, ['claim', '--chat', 'c', '--kind', 'k', '--pid', String(j.pid)])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(tickets(e)[0].state, 'running')
  } finally { j.kill() }
})

test('eight jobs racing for one slot all run, one at a time', async () => {
  const e = env({ HEAVY_LIMIT: '1' })
  const marks = path.join(e.HEAVY_QUEUE_DIR, 'marks.log')
  // Each job notes its start and end; with one slot no two may overlap.
  const body = `const fs=require('fs');fs.appendFileSync(${JSON.stringify(marks)},'s\\n');setTimeout(()=>{fs.appendFileSync(${JSON.stringify(marks)},'e\\n')},150)`
  const runs = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    queue({ ...e }, ['run', '--chat', 'c' + i, '--kind', 'k', '--', process.execPath, '-e', body])))
  for (const r of runs) assert.equal(r.code, 0, r.stderr)
  const seq = fs.readFileSync(marks, 'utf8').trim().split('\n')
  assert.equal(seq.length, 16)
  for (let i = 0; i < seq.length; i += 2) assert.deepEqual(seq.slice(i, i + 2), ['s', 'e'])
  assert.equal(fs.existsSync(path.join(e.HEAVY_QUEUE_DIR, 'lock')), false)
})

test('a lock that never frees ends a one-off command with a clear message', async () => {
  const e = env({ HEAVY_QUEUE_LOCK_WAIT_MS: '600' })
  fs.mkdirSync(path.join(e.HEAVY_QUEUE_DIR, 'lock'), { recursive: true }) // this test's own folder
  const r = await queue(e, ['status'])
  assert.equal(r.code, 2)
  assert.match(r.stderr, /Ask the owner before removing/)
})

// ─── Process identity: a reused pid is not the ticket's process ───────────────
import { parseWinProcs, parsePsProcs } from './heavy-queue.mjs'

test('Windows Get-Process lines parse to start time and image', () => {
  const m = parseWinProcs('85900|639000000000000000|python\r\n70284|639000000123450000|msedge\r\n1|||\r\n')
  assert.equal(m.get(85900).image, 'python')
  assert.equal(m.get(70284).image, 'msedge')
  assert.notEqual(m.get(85900).start, m.get(70284).start)
  assert.equal(m.get(70284).startMs - m.get(85900).startMs, 12345)
})

test('POSIX ps lines parse to start time and image', () => {
  const m = parsePsProcs('  123 Wed Dec 17 14:24:01 2026 /usr/bin/node\n 4567 Thu Dec 18 09:05:59 2026 python3\n')
  assert.equal(m.get(123).image, 'node')
  assert.equal(m.get(123).start, 'Wed Dec 17 14:24:01 2026')
  assert.equal(m.get(4567).image, 'python3')
  assert.ok(m.get(4567).startMs > m.get(123).startMs)
})

function writeTicketFile(e, t) {
  const dir = path.join(e.HEAVY_QUEUE_DIR, 'tickets')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, t.id + '.json'), JSON.stringify(t))
}

test('claim records the job identity, and status shows it running', async () => {
  const e = env()
  const j = job(20000)
  try {
    const c = await queue(e, ['claim', '--chat', 'c', '--kind', 'k', '--pid', String(j.pid)])
    assert.equal(c.code, 0, c.stderr)
    const [t] = tickets(e)
    assert.ok(t.pidId && t.pidId.start && /^node/.test(t.pidId.image), JSON.stringify(t.pidId))
    const s = await queue(e, ['status'])
    assert.match(s.stdout, new RegExp('running\\s+' + t.id))
  } finally { j.kill() }
})

test('a waiting ticket whose pid now has another start time is dead and holds no place', async () => {
  const e = env({ HEAVY_LIMIT: '1' })
  const other = job(20000) // stands in for the program that got the old pid
  try {
    writeTicketFile(e, { id: 'old1', chat: 'gone', kind: 'k', cmd: 'x', state: 'waiting', waiterPid: other.pid, waiterId: { start: '1', startMs: 1, image: 'node' }, pid: other.pid, queuedAt: 1 })
    const s = await queue(e, ['status'])
    assert.match(s.stdout, /dead\s+old1/)
    const r = await queue(e, ['run', '--chat', 'b', '--kind', 'k', '--', process.execPath, '-e', 'process.exit(0)'])
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.ms < 4000, `run waited behind a dead ticket (${r.ms} ms)`)
  } finally { other.kill() }
})

test('a running ticket whose pid now runs another program frees its slot', async () => {
  const e = env({ HEAVY_LIMIT: '1' })
  const other = job(20000)
  try {
    writeTicketFile(e, { id: 'old2', chat: 'gone', kind: 'k', cmd: 'x', state: 'running', pid: other.pid, pidId: { start: null, image: 'msedge' }, queuedAt: 1, startedAt: 1 })
    const r = await queue(e, ['run', '--chat', 'b', '--kind', 'k', '--', process.execPath, '-e', 'process.exit(0)'])
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.ms < 4000, `run waited behind a dead ticket (${r.ms} ms)`)
  } finally { other.kill() }
})

test('an old ticket with no identity is dead when its waiter pid is no longer a node process', async () => {
  const other = job(20000)
  const e = env({ HEAVY_QUEUE_FAKE_PROCS: JSON.stringify({ [other.pid]: { start: 'x', image: 'msedge' } }) })
  try {
    writeTicketFile(e, { id: 'old3', chat: 'gone', kind: 'k', cmd: 'x', state: 'waiting', waiterPid: other.pid, pid: other.pid, queuedAt: 1 })
    assert.match((await queue(e, ['status'])).stdout, /dead\s+old3/)
  } finally { other.kill() }
})

// ─── Hold ─────────────────────────────────────────────────────────────────────
test('during a hold, run waits even with free slots, and starts after resume', async () => {
  const e = env({ HEAVY_LIMIT: '2' })
  const marks = path.join(e.HEAVY_QUEUE_DIR, 'ran.txt')
  const h = await queue(e, ['hold', '--reason', 'owner pause test'])
  assert.equal(h.code, 0, h.stderr)
  const st = await queue(e, ['status'])
  assert.match(st.stdout.split('\n')[0], /^HOLD since .*owner pause test/)
  const p = queue(e, ['run', '--chat', 'c', '--kind', 'k', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marks)}, 'x')`])
  await new Promise(r => setTimeout(r, 6000))
  assert.equal(fs.existsSync(marks), false, 'the job started during the hold')
  assert.equal(tickets(e).filter(t => t.state === 'waiting').length, 1) // place kept
  const res = await queue(e, ['resume'])
  assert.match(res.stdout, /resumed/)
  const r = await p
  assert.equal(r.code, 0, r.stderr)
  assert.equal(fs.existsSync(marks), true)
  assert.match((await queue(e, ['resume'])).stdout, /not on hold/)
})

// ─── Dead tickets clear themselves ────────────────────────────────────────────
function cleared(e) {
  const dir = path.join(e.HEAVY_QUEUE_DIR, 'cleared')
  return fs.existsSync(dir) ? fs.readdirSync(dir).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : []
}

/** The pid of a process that has just ended. */
async function endedPid() {
  const j = job(1)
  await new Promise(r => j.on('exit', r))
  return j.pid
}

const ids = list => list.map(t => t.id).sort()

test('status, run and claim each move a dead ticket to the cleared folder, unchanged', async () => {
  const live = job(20000)
  try {
    for (const args of [
      ['status'],
      ['run', '--chat', 'c', '--kind', 'k', '--', process.execPath, '-e', 'process.exit(0)'],
      ['claim', '--chat', 'c', '--kind', 'k', '--pid', String(live.pid)],
    ]) {
      const e = env()
      const pid = await endedPid()
      const t = { id: 'gone1', chat: 'a', kind: 'k', cmd: 'x', state: 'running', waiterPid: pid, pid, queuedAt: 1, startedAt: 2 }
      writeTicketFile(e, t)
      const r = await queue(e, args)
      assert.equal(r.code, 0, r.stderr)
      assert.deepEqual(cleared(e), [t], args[0])
      assert.equal(tickets(e).some(x => x.id === 'gone1'), false, args[0])
    }
  } finally { live.kill() }
})

test('live tickets are never cleared', async () => {
  const e = env()
  const j = job(20000)
  try {
    const c = await queue(e, ['claim', '--chat', 'c', '--kind', 'k', '--pid', String(j.pid)])
    writeTicketFile(e, { id: 'wait1', chat: 'a', kind: 'k', cmd: 'x', state: 'waiting', waiterPid: j.pid, pid: j.pid, queuedAt: 1 })
    await queue(e, ['status'])
    assert.deepEqual(ids(tickets(e)), [c.stdout, 'wait1'].sort())
    assert.equal(cleared(e).length, 0)
  } finally { j.kill() }
})

test('a ticket stays while its queue process is alive, even after its job ended', async () => {
  const e = env()
  const waiter = job(20000)
  try {
    writeTicketFile(e, { id: 'half1', chat: 'a', kind: 'k', cmd: 'x', state: 'running', waiterPid: waiter.pid, pid: await endedPid(), queuedAt: 1, startedAt: 2 })
    assert.match((await queue(e, ['status'])).stdout, /dead\s+half1/)
    assert.deepEqual(ids(tickets(e)), ['half1'])
    assert.equal(cleared(e).length, 0)
  } finally { waiter.kill() }
})

test('a dead waiting ticket stays while its job process is alive', async () => {
  const e = env()
  const other = job(20000)
  try {
    writeTicketFile(e, { id: 'half2', chat: 'a', kind: 'k', cmd: 'x', state: 'waiting', waiterPid: await endedPid(), pid: other.pid, queuedAt: 1 })
    await queue(e, ['status'])
    assert.deepEqual(ids(tickets(e)), ['half2'])
  } finally { other.kill() }
})

test('a reused pid clears the ticket only when a recorded identity proves it', async () => {
  const other = job(20000)
  const e = env({ HEAVY_QUEUE_FAKE_PROCS: JSON.stringify({ [other.pid]: { start: 'new', image: 'msedge' } }) })
  const t = { chat: 'a', kind: 'k', cmd: 'x', state: 'waiting', waiterPid: other.pid, pid: other.pid, queuedAt: 1 }
  try {
    writeTicketFile(e, { ...t, id: 'proven', waiterId: { start: 'old', image: 'node' } })
    writeTicketFile(e, { ...t, id: 'unsure' }) // no identity recorded: dead, but not proven
    const s = await queue(e, ['status'])
    assert.match(s.stdout, /dead\s+proven.*cleared to history/)
    assert.match(s.stdout, /dead\s+unsure/)
    assert.deepEqual(ids(cleared(e)), ['proven'])
    assert.deepEqual(ids(tickets(e)), ['unsure'])
  } finally { other.kill() }
})

test('history lists cleared tickets newest first, and status warns about jobs that never started', async () => {
  const e = env()
  assert.equal((await queue(e, ['history'])).stdout, 'no cleared tickets')
  const dir = path.join(e.HEAVY_QUEUE_DIR, 'cleared')
  fs.mkdirSync(dir, { recursive: true })
  const put = (at, id, state) => fs.writeFileSync(path.join(dir, `${at}-${id}.json`), JSON.stringify({ id, chat: 'a', kind: 'k', cmd: 'x', state }))
  const now = Date.now()
  put(now - 48 * 3600000, 'oldwait', 'waiting') // too old for the warning
  put(now - 2000, 'ran', 'running')
  put(now - 1000, 'lost', 'waiting')
  const lines = (await queue(e, ['history'])).stdout.split('\n')
  assert.equal(lines.length, 3)
  assert.match(lines[0], /lost\s+NEVER STARTED/)
  assert.match(lines[1], /ran\s+ended without releasing/)
  assert.match(lines[2], /oldwait\s+NEVER STARTED/)
  assert.equal((await queue(e, ['history', '1'])).stdout.split('\n').length, 1)
  assert.match((await queue(e, ['status'])).stdout, /^1 job\(s\) cleared in the last 24 h NEVER STARTED/m)
})
