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
