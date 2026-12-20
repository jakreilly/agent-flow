import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { addWork, nextWindowStart, RateBook, windowEnd } from './eta'
import { parseEventLog, parseStatusJson, lastCount, parseTime } from './status-file'
import { COLLECTORS, eventLogRow, machineOf, stepLogRow, releaseReading, stackReading, queueRows, taskRow, type Ctx } from './collectors'
import { checkHosts, HostPoller, Jobs } from './hosts'
import { buildShScript, parseShReply, q, qPath } from './linux'
import { containerRows, longProcessRows, parsePs, raidReading, runnerRows, vmRows } from './linux-rows'
import { buildScript, command, parseReply, runAsks, sshReason, type PsReply } from './powershell'
import { JOBS_HTML } from './page'
import type { HostConfig } from './types'

const MIN = 60_000
const CST = -360
const at = (iso: string) => Date.parse(iso)
const ctx = (now: number, over: Partial<Ctx> = {}): Ctx => ({ now, hostNow: now, offsetMin: CST, rates: new RateBook(), memory: new Map(), ...over })
const night = { from: '02:45', to: '09:15' }

// ─── ETA ─────────────────────────────────────────────────────────────────────

test('a quiet window is found in host time, also across midnight', () => {
  assert.equal(windowEnd(at('2026-01-10T09:00:00Z'), night, CST), at('2026-01-10T15:15:00Z')) // 03:00 local
  assert.equal(windowEnd(at('2026-01-10T15:15:00Z'), night, CST), undefined) // 09:15 local: just closed
  const late = { from: '23:00', to: '01:00' }
  assert.equal(windowEnd(at('2026-01-10T00:30:00Z'), late, 0), at('2026-01-10T01:00:00Z'))
  assert.equal(windowEnd(at('2026-01-10T23:30:00Z'), late, 0), at('2026-01-11T01:00:00Z'))
  assert.equal(nextWindowStart(at('2026-01-10T20:00:00Z'), night, CST), at('2026-01-11T08:45:00Z'))
})

test('work that meets a quiet window ends after it', () => {
  const start = at('2026-01-11T07:45:00Z') // 01:45 local, one hour before the window
  assert.equal(addWork(start, 30 * MIN, night, CST), start + 30 * MIN)
  assert.equal(addWork(start, 120 * MIN, night, CST), at('2026-01-11T16:15:00Z')) // 1 h before, 1 h after 09:15
  assert.equal(addWork(start, 120 * MIN, undefined, CST), start + 120 * MIN)
})

test('speed needs three minutes of measured change, and survives a new part', () => {
  const b = new RateBook()
  assert.equal(b.add('j', '3', 100, 0).rate, undefined)
  assert.equal(b.add('j', '3', 110, MIN).rate, undefined)
  assert.equal(b.add('j', '3', 130, 3 * MIN).rate, 30 / 180)
  const next = b.add('j', '4', 2, 4 * MIN)
  assert.equal(next.rate, 30 / 180, 'the old speed is kept until the new part is measured')
  assert.equal(next.changedAt, 4 * MIN)
  assert.equal(b.add('j', '4', 2, 10 * MIN).rate, undefined, 'no change measured: no speed')
})

test('old points leave the half-hour measurement', () => {
  const b = new RateBook()
  for (let m = 0; m <= 60; m++) b.add('j', '', m <= 30 ? m * 10 : 300 + (m - 30), m * MIN)
  const r = b.add('j', '', 331, 61 * MIN)
  assert.ok(Math.abs(r.rate! * 60 - 1) < 0.01)
  assert.equal(r.spanMs, 30 * MIN)
})

// ─── Event logs ──────────────────────────────────────────────────────────────

const RUN = ['2026-01-10T12:00:00 RUNNER UP parts 3 to 12, user someone', '2026-01-10T12:00:01 STARTED part 3', '2026-01-10T12:50:00 FINISHED part 3 items 2000 proposals 9 errors 0', '2026-01-10T12:50:00 STARTED part 4']

test('an event log gives exact part counts and host times', () => {
  const r = parseEventLog(RUN.join('\r\n'), CST)!
  assert.equal(r.state, 'running')
  assert.deepEqual([r.partsDone, r.partsTotal, r.currentPart], [1, 10, 4])
  assert.equal(r.startedAt, at('2026-01-10T18:00:00Z'))
})

test('an event log ends done or failed, and a new run starts from zero', () => {
  const done = parseEventLog([...RUN, '2026-01-10T13:00:00 ALL DONE (parts 3 to 12)', '2026-01-10T13:00:01 TASK REMOVED'].join('\n'), CST)!
  assert.equal(done.state, 'done')
  assert.equal(done.taskRemoved, true)
  const failed = [...RUN, '2026-01-10T13:00:00 FAILED part 4 disk full']
  assert.equal(parseEventLog(failed.join('\n'), CST)!.state, 'failed')
  const again = parseEventLog([...failed, '2026-01-10T14:00:00 RUNNER UP parts 4 to 12', '2026-01-10T14:00:01 STARTED part 4'].join('\n'), CST)!
  assert.deepEqual([again.state, again.partsDone, again.partsTotal], ['running', 0, 9])
  const plain = parseEventLog('2026-01-10T09:30:00 STARTED\n2026-01-10T09:31:00 db backup ok\n2026-01-10T09:38:00 FINISHED paths=334', CST)!
  assert.equal(plain.state, 'done')
  assert.equal(parseEventLog('hello', CST), undefined)
})

test('between parts the runner waits; it is not finished', () => {
  const r = parseEventLog(RUN.slice(0, 3).join('\n'), CST)!
  assert.equal(r.state, 'waiting')
  assert.equal(r.partsDone, 1)
})

test('the last count of a log tail wins, and an impossible one is refused', () => {
  assert.deepEqual(lastCount('  12 of 2000 items\n  1,470 of 2,000 items (731 now)'), { done: 1470, total: 2000 })
  assert.equal(lastCount('part 3 of 12'), undefined)
  assert.equal(lastCount('30 of 20 items'), undefined)
})

const spec = { type: 'event-log', name: 'faces', path: 'x', task: 'T', unit: 'items', pausedIn: night }
const reading = (over: object = {}) => ({ found: true, text: RUN.join('\n'), detail: { name: 'part-4.log', text: '222 of 2000 items' }, task: { found: true, state: 'Running', lastRun: at('2026-01-10T18:00:00Z') }, ...over })

test('a run shows its parts, the count in the part, and an ETA only once measured', () => {
  const c = ctx(at('2026-01-10T19:10:00Z'))
  const first = eventLogRow(spec, reading(), c, 'k')
  assert.deepEqual([first.state, first.progress?.done, first.progress?.total, first.part?.done, first.part?.total], ['running', 1, 10, 222, 2000])
  assert.equal(first.part?.etaAt, undefined)
  const later = { ...c, now: c.now + 10 * MIN, hostNow: c.now + 10 * MIN }
  const r = eventLogRow(spec, reading({ detail: { name: 'part-4.log', text: '322 of 2000 items' } }), later, 'k')
  assert.equal(r.part?.rate, 100 / 600)
  assert.equal(r.part?.etaAt, later.now + (1678 / 10) * MIN)
  // 9 parts of 2000 less 322 at 10 a minute is 1767.8 min; from 13:20 it crosses the pause (390 min) once, and ends at 01:17 local.
  assert.equal(r.progress?.etaAt, later.now + (1767.8 + 390) * MIN)
})

test('a count from another part is never shown for this one', () => {
  const r = eventLogRow(spec, reading({ detail: { name: 'part-3.log', text: '2000 of 2000 items' } }), ctx(at('2026-01-10T19:00:00Z')), 'k')
  assert.equal(r.part, undefined)
  assert.match(r.detail!, /no count yet/)
})

test('a log that says running while its task is gone is stopped, not running', () => {
  const c = ctx(at('2026-01-10T19:00:00Z'))
  assert.equal(eventLogRow(spec, reading({ task: { found: false } }), c, 'k').state, 'stopped')
  assert.equal(eventLogRow(spec, reading({ task: { found: true, state: 'Ready' } }), c, 'k').state, 'stopped')
  const unsure = eventLogRow(spec, reading({ task: { error: 'busy' } }), c, 'k')
  assert.equal(unsure.state, 'running')
  assert.match(unsure.detail!, /could not be checked/)
})

test('an end line from an older run does not hide a running task', () => {
  const r = eventLogRow(spec, reading({ text: '2026-01-09T09:00:00 STARTED\n2026-01-09T09:10:00 FINISHED' }), ctx(at('2026-01-10T19:00:00Z')), 'k')
  assert.equal(r.state, 'running')
  assert.equal(r.endedAt, undefined)
})

test('in the window the run is paused; with no change for long it is silent', () => {
  const c = ctx(at('2026-01-11T10:00:00Z')) // 04:00 local
  assert.equal(eventLogRow(spec, reading(), c, 'k').state, 'paused')
  const d = ctx(at('2026-01-10T19:00:00Z'))
  eventLogRow(spec, reading(), d, 'k')
  assert.equal(eventLogRow(spec, reading(), { ...d, now: d.now + 50 * MIN, hostNow: d.now + 50 * MIN }, 'k').state, 'silent')
})

// ─── Status files ────────────────────────────────────────────────────────────

const file = (o: object, over: object = {}) => ({ name: 'a.json', text: '\uFEFF' + JSON.stringify(o), ...over })

test('a status file keeps exact totals and times', () => {
  const now = at('2026-01-10T12:00:00Z')
  const r = parseStatusJson(file({ v: 1, name: 'hash', state: 'running', done: 5, total: 9, unit: 'files', startedAt: '2026-01-10T05:00:00-06:00', updatedAt: now - 1000 }), now, now)!
  assert.deepEqual([r.state, r.progress?.done, r.progress?.total, r.startedAt], ['running', 5, 9, at('2026-01-10T11:00:00Z')])
})

test('a running file that went quiet, or whose process ended, is not running', () => {
  const now = at('2026-01-10T12:00:00Z')
  assert.equal(parseStatusJson(file({ state: 'running', updatedAt: now - 16 * MIN }), now, now)!.state, 'silent')
  assert.equal(parseStatusJson(file({ state: 'running', heartbeatS: 1200, updatedAt: now - 16 * MIN }), now, now)!.state, 'running')
  assert.equal(parseStatusJson(file({ state: 'running', pid: 1, updatedAt: now }, { pidAlive: false }), now, now)!.state, 'stopped')
  assert.equal(parseStatusJson(file({ state: 'done', pid: 1, updatedAt: now - 60 * MIN }, { pidAlive: false }), now, now)!.state, 'done')
  assert.equal(parseStatusJson({ name: 'a.json', text: '{oops' }, now, now)!.state, 'unknown')
})

test('a time without a zone is refused', () => {
  assert.equal(parseTime('2026-01-10T12:00:00'), undefined)
  assert.equal(parseTime('2026-01-10T12:00:00Z'), at('2026-01-10T12:00:00Z'))
})

// ─── Tasks, machine and services ─────────────────────────────────────────────

test('scheduled task results become states', () => {
  const t = (o: object) => taskRow({ name: 'n', state: 'Ready', lastRun: 1e12, lastResult: 0, triggers: 1, ...o }, 1).state
  assert.equal(t({ state: 'Running', lastResult: 267009 }), 'running')
  assert.equal(t({ nextRun: 2e12 }), 'scheduled')
  assert.equal(t({}), 'done')
  assert.equal(t({ lastResult: 1 }), 'failed')
  assert.equal(t({ lastResult: 267011, lastRun: null }), 'idle')
  assert.equal(t({ state: 'Disabled' }), 'off')
  assert.equal(taskRow({ name: 'n', state: 'Ready', lastRun: 1e12, lastResult: -2147020576, triggers: 1 }, 1).detail, 'Last result 0x800710E0.')
})

test('CPU is the average between two reads, unknown on the first', () => {
  const c = ctx(0)
  const d = { memTotalKB: 1024 * 100, memFreeKB: 1024 * 40, drives: [{ name: 'D:', free: 1024 ** 3, size: 2 * 1024 ** 3 }], gpu: 'GPU X, 5, 100, 8000, 40' }
  assert.equal(machineOf({ ...d, idle100ns: '1000', stamp100ns: '10000' }, c).cpu, undefined)
  const m = machineOf({ ...d, idle100ns: '1250', stamp100ns: '11000' }, c)
  assert.equal(m.cpu, 75)
  assert.deepEqual([m.memUsedMB, m.gpu?.util, m.drives[0].freeGB], [60, 5, 1])
})

test('server queue, Docker and release readings', () => {
  const [r, w] = queueRows([{ id: '1', status: 'RUNNING', description: 'Scan', progress: 0.4567 }, { id: '2', status: 'READY', progress: -1 }], 'Media server', ctx(0), 'k')
  assert.deepEqual([r.state, r.progress?.done, w.state, w.progress], ['running', 45.7, 'waiting', undefined])
  assert.match(stackReading({ err: 'failed to connect to the docker API: The system cannot find the file specified' }, ctx(0)).facts![0].value, /not running/)
  assert.throws(() => stackReading({ err: 'context deadline exceeded' }, ctx(0)), /did not answer/)
  assert.equal(stackReading({ out: 'supabase_db_shop\nsupabase_auth_shop\n' }, ctx(0)).rows![0].detail, '2 containers')
  const rel = releaseReading([{ id: 'a', status: 'pending', label: 'Stage' }, { id: 'b', status: 'done', label: 'Prod', finishedAt: '2026-01-10T12:00:00Z' }], ctx(0))
  assert.equal(rel.rows!.length, 1)
  assert.equal(rel.facts![0].value, '1 open')
})

// ─── Hosts ───────────────────────────────────────────────────────────────────

const host = (over: Partial<HostConfig> = {}): HostConfig => ({ id: 'box', name: 'Box', reach: { type: 'ssh', target: 'me@box.example.ts.net' }, collectors: [{ type: 'scheduled-tasks' }], ...over })
const reply = (tasks: object[]): PsReply => ({ at: Date.now(), offsetMin: 0, tookMs: 5, r: { '0:scheduled-tasks': { data: tasks } } })

test('a host that stops answering is unreachable, and its running row is not known', async () => {
  let up = true
  const p = new HostPoller(host(), undefined, async () => { if (!up) throw new Error('gone'); return reply([{ name: 'long job', state: 'Running', lastRun: 1e12, lastResult: 267009 }]) })
  assert.equal((await p.view(Date.now())).state, 'pending')
  await p.poll()
  let v = await p.view(Date.now())
  assert.deepEqual([v.state, v.rows[0].state], ['ok', 'running'])
  const readAt = v.rows[0].readAt
  up = false
  await p.poll()
  v = await p.view(Date.now())
  assert.deepEqual([v.state, v.error, v.rows[0].state, v.rows[0].lastState, v.rows[0].readAt], ['unreachable', 'gone', 'unknown', 'running', readAt])
})

test('one failed part makes the host partly read, never idle', async () => {
  const p = new HostPoller(host({ collectors: [{ type: 'scheduled-tasks' }, { type: 'machine' }] }), undefined, async () => ({ ...reply([]), r: { '0:scheduled-tasks': { error: 'denied' }, '1:machine': { data: {} } } }))
  await p.poll()
  const v = await p.view(Date.now())
  assert.deepEqual([v.state, v.error], ['partial', 'denied'])
})

test('a reading that is too old says so', async () => {
  const p = new HostPoller(host(), undefined, async () => reply([]))
  await p.poll()
  assert.equal((await p.view(Date.now() + 10 * MIN)).state, 'stale')
})

test('a remote host is read at most once a minute, and less with nobody on the page', async () => {
  const p = new HostPoller(host({ pollSeconds: 5 }), undefined, async () => reply([]))
  assert.equal(p.pollS, 60)
  const t = Date.now()
  await p.poll(t)
  assert.equal(p.due(t + 59_000, true), false)
  assert.equal(p.due(t + 60_000, true), true)
  assert.equal(p.due(t + 299_000, false), false)
})

test('a job with a status log and a task is one row', async () => {
  const p = new HostPoller(host({ collectors: [{ type: 'scheduled-tasks' }, { type: 'event-log', name: 'faces', path: 'x', task: 'T' }] }), undefined, async () => ({
    ...reply([]), r: { '0:scheduled-tasks': { data: [{ name: 'T', state: 'Running', lastRun: 1e12, lastResult: 267009 }] }, '1:event-log': { data: { found: true, text: RUN.join('\n'), task: { found: true, state: 'Running' } } } },
  }))
  await p.poll()
  assert.deepEqual((await p.view(Date.now())).rows.map(r => r.name), ['faces'])
})

const many = { ...spec, task: undefined, taskMatch: '^T', parts: [3, 12] }
const HELD = [...RUN, '2026-01-10T14:00:00 STOPPED part 4 (pause for updates)']
const T1 = { name: 'T one', state: 'Ready', lastRun: at('2026-01-10T18:00:00Z') }

test('a run stopped to pause shows as paused with its count, and names the task that will go on', () => {
  const c = ctx(at('2026-01-10T20:05:00Z'))
  const held = { text: HELD.join('\n'), task: undefined }
  const r = eventLogRow(many, reading({ ...held, tasks: [T1] }), c, 'k')
  assert.deepEqual([r.state, r.part?.done, r.part?.etaAt, r.progress?.done, r.progress?.total, r.task], ['paused', 222, undefined, 1, 10, 'T one'])
  assert.equal(eventLogRow(many, reading({ ...held, tasks: [] }), c, 'k').state, 'paused')
  const ready = eventLogRow(many, reading({ ...held, tasks: [T1, { name: 'T two', state: 'Ready' }] }), c, 'k')
  assert.match(ready.detail!, /task "T two"/)
  // With no such line, a task that is gone is an early stop.
  assert.equal(eventLogRow(many, reading({ task: undefined, tasks: [T1] }), c, 'k').state, 'stopped')
  assert.equal(parseEventLog([...RUN, '2026-01-10T14:00:00 STOPPED by the user'].join('\n'), CST)!.state, 'stopped')
})

test('a resumed run keeps the finished parts, and an early stop after it is not hidden', () => {
  const text = [...HELD, '2026-01-10T16:00:00 RUNNER UP parts 4 to 12', '2026-01-10T16:00:01 STARTED part 4'].join('\n')
  const two = { name: 'T two', state: 'Running', lastRun: at('2026-01-10T22:00:00Z') }
  const r = eventLogRow(many, reading({ text, task: undefined, tasks: [T1, two] }), ctx(at('2026-01-10T22:05:00Z')), 'k')
  assert.deepEqual([r.state, r.progress?.done, r.progress?.total, r.task, r.olderTasks], ['running', 1, 10, 'T two', ['T one']])
  assert.equal(eventLogRow(many, reading({ text, task: undefined, tasks: [T1, { ...two, state: 'Ready' }] }), ctx(at('2026-01-10T22:05:00Z')), 'k').state, 'stopped')
})

test('PAUSED and RESUMED lines are read', () => {
  const p = [...RUN, '2026-01-10T14:00:00 PAUSED for updates']
  assert.equal(parseEventLog(p.join('\n'), CST)!.state, 'paused')
  const r = parseEventLog([...p, '2026-01-10T15:00:00 RESUMED'].join('\n'), CST)!
  assert.deepEqual([r.state, r.currentPart], ['running', 4])
})

const words = { start: '^GO', end: '^CHECKS DONE', fail: '^(FAILED|STOPPED|CHECKS DONE, [1-9])', steps: [{ match: '^STEP 1', label: 'updates' }, { match: '^STEP 2', label: 'restart', gap: true }, { match: '^AFTER', label: 'checks' }] }
const steps = (lines: string[], now: string, tasks: object[] = []) =>
  stepLogRow({ type: 'step-log', name: 'switch', path: 'x', taskMatch: 'S', words }, { found: true, text: lines.join('\n'), tasks }, ctx(at(now)), 'k')
const S = { name: 'S', state: 'Running', lastRun: 1 }

test('a step log: not started, running, over a restart, done', () => {
  const l = ['2026-01-10T09:00:00 WAITING for a slot']
  assert.deepEqual([steps(l, '2026-01-10T15:01:00Z').state, steps(l, '2026-01-10T15:01:00Z').progress], ['waiting', undefined])
  l.push('2026-01-10T10:00:00 GO', '2026-01-10T10:01:00 STEP 1 updates', '2026-01-10T10:02:00 installed')
  const run = steps(l, '2026-01-10T16:03:00Z', [S])
  assert.deepEqual([run.state, run.progress?.done, run.progress?.total], ['running', 0, 3])
  assert.equal(steps(l, '2026-01-10T16:05:00Z').state, 'stopped')
  l.push('2026-01-10T10:10:00 STEP 2 restart', '2026-01-10T10:10:01 TASK REMOVED')
  assert.deepEqual([steps(l, '2026-01-10T16:15:00Z').state, steps(l, '2026-01-10T16:15:00Z').progress?.done], ['waiting', 1])
  assert.equal(steps(l, '2026-01-10T16:45:00Z').state, 'stopped')
  l.push('2026-01-10T10:20:00 AFTER RESTART', '2026-01-10T10:21:00 CHECK OK disks')
  assert.equal(steps(l, '2026-01-10T16:21:30Z', [S]).progress?.done, 2)
  const end = steps([...l, '2026-01-10T10:22:00 CHECKS DONE, 0 failed', '2026-01-10T10:22:01 TASK REMOVED'], '2026-01-10T16:30:00Z')
  assert.deepEqual([end.state, end.progress?.done, end.detail], ['done', 3, 'CHECKS DONE, 0 failed'])
  const bad = [...l, '2026-01-10T10:22:00 CHECKS DONE, 2 failed', '2026-01-10T10:22:01 TASK REMOVED']
  assert.equal(steps(bad, '2026-01-10T16:30:00Z').state, 'failed')
  // The checks run again after a fix: the job goes on from that step.
  bad.push('2026-01-10T10:31:00 AFTER RESTART')
  assert.deepEqual([steps(bad, '2026-01-10T16:31:20Z', [S]).state, steps(bad, '2026-01-10T16:31:20Z', [S]).progress?.done], ['running', 2])
  assert.equal(steps([...bad, '2026-01-10T10:32:00 CHECKS DONE, 0 failed'], '2026-01-10T16:33:00Z').state, 'done')
})

test('the config is checked, and a host that is off is never contacted', async () => {
  const { hosts, problems } = checkHosts([host(), host(), { id: 'x', name: 'X', reach: { type: 'telnet' } }, host({ id: 'y', collectors: [{ type: 'nope' }] })])
  assert.equal(hosts.length, 2)
  assert.equal(problems.length, 3)
  let calls = 0
  const p = new HostPoller(host({ enabled: false }), undefined, async () => { calls++; return reply([]) })
  assert.equal(p.due(Date.now(), true), false)
  await p.poll()
  assert.equal((await p.view(Date.now())).state, 'not-connected')
  assert.equal(calls, 0)
})

test('the shared example config is valid', () => {
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'docs', 'hosts.example.json'), 'utf8'))
  const { hosts, problems } = checkHosts(example.hosts)
  assert.deepEqual(problems, [])
  assert.ok(hosts.some(h => h.collectors.some(c => COLLECTORS[c.type].stub)))
})

// ─── The shell read ──────────────────────────────────────────────────────────

test('ssh targets cannot become options, and reasons carry no address', () => {
  assert.throws(() => command({ type: 'ssh', target: '-oProxyCommand=x' }))
  assert.ok(command({ type: 'ssh', target: 'me@box' }).args.includes('BatchMode=yes'))
  assert.doesNotMatch(sshReason('ssh: connect to host 10.0.0.9 port 22: Connection timed out'), /10\.0/)
})

test('options travel as data, and noise around the answer is skipped', () => {
  assert.doesNotMatch(buildScript([{ key: 'a', kind: 'files', path: "'; Remove-Item x; '" }]), /Remove-Item/)
  assert.equal(parseReply('banner\r\n@@FLEET@@{"at":1}\r\n')?.at, 1)
  assert.equal(parseReply('banner'), undefined)
})

test('a server queue never sends a mutation', async () => {
  await assert.rejects(async () => COLLECTORS['graphql-queue'].read({ type: 'graphql-queue', url: 'http://127.0.0.1:1', field: 'x', query: 'mutation { stopAll }' }, ctx(0), undefined, 'k'), /never mutations/)
})

test('the script is read-only', () => {
  assert.doesNotMatch(buildScript([]), /Set-|Remove-|Stop-|Start-(?!Sleep)|Restart-|Register-|New-Item|Out-File|Add-Content|Invoke-/)
})

const win = { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }

test('the script reads this PC: files, processes, tasks and machine', win, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-test-'))
  fs.writeFileSync(path.join(dir, 'live.json'), JSON.stringify({ name: 'live', state: 'running', pid: process.pid, updatedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, 'gone.json'), JSON.stringify({ name: 'gone', state: 'running', pid: 999999, updatedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, 'status.txt'), RUN.join('\r\n'))
  fs.writeFileSync(path.join(dir, 'part-4.log'), '7 of 2000 items')
  const r = (await runAsks({ type: 'local' }, [
    { key: 'dir', kind: 'files', dir }, { key: 'none', kind: 'files', dir: path.join(dir, 'nope') },
    { key: 'log', kind: 'files', path: path.join(dir, 'status.txt'), detail: path.join(dir, 'part-*.log'), task: 'no such task here' },
    { key: 'proc', kind: 'processes', names: ['node', 'no-such-program'] }, { key: 'm', kind: 'machine' }, { key: 't', kind: 'tasks', include: '^no such task here$' },
  ])).r
  const byName = Object.fromEntries(r.dir.data.files.map((f: any) => [f.name, f.pidAlive]))
  assert.deepEqual(byName, { 'live.json': true, 'gone.json': false })
  assert.equal(r.none.data.found, false)
  assert.deepEqual([r.log.data.text.includes('RUNNER UP'), r.log.data.detail.name, r.log.data.task.found], [true, 'part-4.log', false])
  assert.deepEqual(r.proc.data.map((p: any) => p.count > 0), [true, false])
  assert.ok(r.m.data.memTotalKB > 0 && r.m.data.drives.length > 0)
  assert.deepEqual(r.t.data ?? [], [])
})

test('both writers make files the reader understands', win, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-test-'))
  const tools = path.join(__dirname, '..', '..', '..', 'tools')
  const read = (f: string) => parseStatusJson({ name: f, text: fs.readFileSync(path.join(dir, f), 'utf8') }, Date.now(), Date.now())!
  const node = (...a: string[]) => execFileSync(process.execPath, [path.join(tools, 'progress-report.mjs'), ...a], { env: { ...process.env, PROGRESS_DIR: dir } })
  node('node job', '--start', '--total', '10', '--unit', 'files')
  assert.deepEqual([read('node-job.json').state, read('node-job.json').progress?.total], ['running', 10])
  node('node job', '4', '10')
  const mid = read('node-job.json')
  assert.deepEqual([mid.state, mid.progress?.done, mid.progress?.unit, !!mid.startedAt], ['running', 4, 'files', true])
  node('node job', '--fail', 'disk full')
  assert.deepEqual([read('node-job.json').state, read('node-job.json').detail, read('node-job.json').progress?.done], ['failed', 'disk full', 4])

  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `. '${path.join(tools, 'job-status.ps1')}'; $j = Start-JobStatus -Name 'PS job' -Total 3 -Unit files -Dir '${dir}'; Update-JobStatus $j -Done 3 -Item 'last'; Complete-JobStatus $j`])
  const ps = read('ps-job.json')
  assert.deepEqual([ps.state, ps.progress?.done, ps.progress?.total, !!ps.startedAt, !!ps.endedAt], ['done', 3, 3, true, true])
})

test('the page has valid script and no control that changes a host', () => {
  const js = /<script>([\s\S]*)<\/script>/.exec(JOBS_HTML)![1]
  assert.doesNotThrow(() => new Function(js))
  assert.doesNotMatch(JOBS_HTML, /<button|<form|method:\s*'POST'/)
})

// ─── Review fixes ────────────────────────────────────────────────────────────

test('a broken host entry is a config problem, never a crash', () => {
  const { hosts, problems } = checkHosts([null, 'x', host({ id: 'z', collectors: [null as any, { type: 'constructor' }, { type: 'machine' }] })])
  assert.deepEqual(hosts.map(h => h.collectors.map(c => c.type)), [['machine']])
  assert.equal(problems.length, 4)
})

test('hosts are first read when the Jobs page is first asked for', async () => {
  let calls = 0
  const jobs = new Jobs([host()], () => ({}) as any, async () => { calls++; return reply([]) })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(calls, 0)
  await jobs.snapshot()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(calls, 1)
  jobs.stop()
})

test('the speed book forgets jobs not seen for a day', () => {
  const b = new RateBook()
  b.add('old', 's', 1, 0)
  b.add('new', 's', 1, 25 * 3600_000)
  assert.equal(b.size, 1)
})

// ─── Linux hosts ─────────────────────────────────────────────────────────────

const LIN = { type: 'ssh' as const, target: 'me@nas', os: 'linux' as const }

test('a Linux host gets sh, and options stay single-quoted words', () => {
  assert.equal(command(LIN).args.at(-1), 'sh -s')
  assert.equal(q(`a'; rm -rf /; '`), `'a'\\''; rm -rf /; '\\'''`)
  assert.equal(qPath('~/jobs/x y'), `"$HOME"'/jobs/x y'`)
  const sh = buildShScript([{ key: '0:event-log', kind: 'files', path: '$(reboot)', detail: '/x/`reboot`*.log' }])
  assert.doesNotMatch(sh.replace(/'[^']*'/g, ''), /reboot/)
  const all = buildShScript((['machine', 'mdstat', 'ps', 'docker', 'vms'] as const).map(kind => ({ key: kind, kind })).concat([{ key: 'f', kind: 'files' as any, dir: '/jobs' }, { key: 'g', kind: 'files' as any, path: '/jobs/s.txt', detail: '/jobs/p-*.log' } as any]))
  assert.doesNotMatch(all, /\b(rm|mv|cp|tee|dd|kill|reboot|shutdown|systemctl|mkdir|touch|chmod|chown|sudo)\b|>\s*[^&/\s]/)
})

const b64 = (s: string) => Buffer.from(s).toString('base64')
const SH_OUT = [
  'motd noise',
  '@@FLEET@@ AT 1768046400000 -0600',
  '@@FLEET@@ BEGIN 0:machine stat', 'cpu  100 0 100 700 100 0 0 0 0 0', '', '@@FLEET@@ END 0:machine stat 0',
  '@@FLEET@@ BEGIN 0:machine meminfo', 'MemTotal:       65536000 kB', 'MemFree:         1000000 kB', 'MemAvailable:   32768000 kB', '', '@@FLEET@@ END 0:machine meminfo 0',
  '@@FLEET@@ BEGIN 0:machine uptime', '3600.00 7200.00', '', '@@FLEET@@ END 0:machine uptime 0',
  '@@FLEET@@ BEGIN 0:machine df',
  'Filesystem     Type  1024-blocks       Used  Available Capacity Mounted on',
  '/dev/md1       btrfs 20000000000 5000000000 15000000000      25% /volume1',
  '/dev/md1       btrfs 20000000000 5000000000 15000000000      25% /volume1/docker/x',
  '/dev/md1       btrfs 20000000000 5000000000 15000000000      25% /home',
  'tmpfs          tmpfs     8000000          0     8000000       0% /run',
  '', '@@FLEET@@ END 0:machine df 0',
  '@@FLEET@@ BEGIN 1:status-dir dir', `FILE 1768046300 1 ${b64('a.json')}`, b64('{"name":"a","state":"running","done":1,"total":4}'), '', '@@FLEET@@ END 1:status-dir dir 0',
  '@@FLEET@@ BEGIN 2:containers docker', 'permission denied while trying to connect to the Docker daemon socket', '', '@@FLEET@@ END 2:containers docker 1',
  '@@FLEET@@ BEGIN _ times', '0m0.01s 0m0.02s', '0m0.10s 0m0.07s', '', '@@FLEET@@ END _ times 0',
].join('\n')

test('the Linux reply reads into the shapes the collectors know', () => {
  const asks = [{ key: '0:machine', kind: 'machine' as const }, { key: '1:status-dir', kind: 'files' as const, dir: '/x' }, { key: '2:containers', kind: 'docker' as const }]
  const r = parseShReply(SH_OUT, asks, 300)!
  assert.deepEqual([r.at, r.offsetMin, r.cpuMs], [1768046400000, -360, 200])
  const m = machineOf(r.r['0:machine'].data, ctx(0))
  assert.deepEqual([m.memTotalMB, m.memUsedMB, m.drives.map(d => d.name), m.bootAt], [64000, 32000, ['/volume1'], 1768046400000 - 3600_000])
  assert.deepEqual(r.r['1:status-dir'].data.files[0], { name: 'a.json', mtime: 1768046300000, pidAlive: true, text: '{"name":"a","state":"running","done":1,"total":4}' })
  assert.match(r.r['2:containers'].error!, /permission denied/)
  assert.equal(parseShReply('no marker', asks, 1), undefined)
})

test('RAID rebuilds show progress and an ETA; a degraded array is a problem', () => {
  const text = `Personalities : [raid5]
md1 : active raid5 sda3[0] sdb3[1] sdc3[2]
      1000 blocks super 1.2 level 5, 64k chunk, algorithm 2 [3/2] [UU_]
      [===>.................]  recovery = 17.5% (175/1000) finish=120.0min speed=204800K/sec
md2 : active raid1 sdd[0]
      100 blocks [2/1] [U_]
md3 : active raid1 sde[0] sdf[1]
      100 blocks [2/2] [UU]
unused devices: <none>`
  const r = raidReading(text, 0)
  assert.deepEqual(r.rows!.map(x => [x.name, x.state, x.progress?.done, x.progress?.etaAt]), [['RAID md1 recovery', 'running', 17.5, 120 * 60_000], ['RAID md2', 'failed', undefined, undefined]])
  assert.equal(r.facts!.filter(f => f.warn).length, 2)
})

test('containers: running is always-on, a bad exit or unhealthy is a problem', () => {
  const out = ['web|nginx|running|Up 3 hours (healthy)', 'db|pg|running|Up 2 days (unhealthy)', 'job|x|exited|Exited (1) 2 hours ago', 'ok|x|exited|Exited (0) 5 minutes ago', 'loop|x|restarting|Restarting (1) 4 seconds ago', 'skip|x|running|Up 1 hour'].join('\n')
  const r = containerRows(out, { exclude: '^skip$' }, 10 * 864e5)
  assert.deepEqual(r.rows!.map(x => [x.name, x.state]), [['web', 'running'], ['db', 'failed'], ['job', 'failed'], ['ok', 'done'], ['loop', 'failed']])
  assert.equal(r.rows![0].startedAt, 10 * 864e5 - 3 * 36e5)
  assert.equal(r.rows![2].endedAt, 10 * 864e5 - 2 * 36e5)
  assert.equal(r.facts![0].value, '1 running, 4 stopped')
})

test('virtual machines from virsh, else from QEMU processes', () => {
  const v = vmRows({ virsh: ' Id   Name    State\n-----------------------\n 1    win11   running\n -    ha      shut off\n', qemu: '' }, 0)
  assert.deepEqual(v.rows!.map(x => [x.name, x.state]), [['win11', 'running'], ['ha', 'off']])
  const q2 = vmRows({ qemu: '  600 /usr/bin/qemu-system-x86_64 -name guest=homeassist,debug-threads=on -m 4096' }, 1_000_000)
  assert.deepEqual(q2.rows!.map(x => [x.name, x.startedAt]), [['homeassist', 400_000]])
})

test('CI runners and long processes come from one process list', () => {
  const ps = parsePs([
    '  10     1  86400  0.1  50000 /home/r/actions-runner/bin/Runner.Listener run --startuptype service',
    '  20    10    600 95.0 2097152 /home/r/actions-runner/bin/Runner.Worker spawnclient 123 456',
    '  30     1   7200 40.0 1048576 /usr/bin/ffmpeg -i in.mkv --token=SECRET out.mkv',
    '  40     2  90000  0.0      0 [kworker/0:1]',
    '  50     1   7200  1.0   1000 /usr/sbin/sshd -D',
  ].join('\n'))
  const r = runnerRows(ps, {}, 1e7)
  assert.deepEqual(r.rows!.map(x => [x.kind, x.state, x.service]), [['CI runner', 'running', true], ['CI runner job', 'running', undefined]])
  assert.equal(r.facts![0].value, '1 online, 1 job running')
  const l = longProcessRows(ps, {}, 1e7)
  assert.deepEqual(l.rows!.map(x => x.name), ['ffmpeg'])
  assert.doesNotMatch(JSON.stringify(l), /SECRET/)
  assert.deepEqual(longProcessRows(ps, { names: 'sshd' }, 1e7).rows!.map(x => x.name), ['sshd'])
})

test('a Linux collector on a Windows host says so, and the reverse', () => {
  assert.match(buildScript([{ key: 'k', kind: 'ps' }]), /Linux reading/)
  assert.match(buildShScript([{ key: 'k', kind: 'tasks' }]), /no tasks reading/)
  assert.ok(parseShReply('@@FLEET@@ AT 1 +0000\n@@FLEET@@ BEGIN k error\nThis host has no tasks reading.\n@@FLEET@@ END k error 3\n', [{ key: 'k', kind: 'tasks' }], 1)!.r.k.error)
})

const sh = { skip: (() => { try { execFileSync('sh', ['-c', 'true']); return false } catch { return 'needs sh' } })() }

test('the sh script reads status files and logs for real', sh, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-sh-')).replace(/\\/g, '/')
  fs.writeFileSync(path.join(dir, 'gone.json'), JSON.stringify({ name: 'gone', state: 'running', pid: 999999 }))
  fs.writeFileSync(path.join(dir, "it's.txt"), RUN.join('\n'))
  fs.writeFileSync(path.join(dir, 'part-4.log'), '7 of 2000 items')
  const asks = [{ key: 'd', kind: 'files' as const, dir }, { key: 'f', kind: 'files' as const, path: `${dir}/it's.txt`, detail: `${dir}/part-*.log` }, { key: 'n', kind: 'files' as const, path: `${dir}/nope` }]
  const out = execFileSync('sh', ['-s'], { input: buildShScript(asks), encoding: 'utf8' })
  const r = parseShReply(out, asks, 1)!
  assert.deepEqual(r.r.d.data.files.map((f: any) => [f.name, f.pidAlive]), [['gone.json', false]])
  assert.deepEqual([r.r.f.data.text.includes('RUNNER UP'), r.r.f.data.detail?.name, r.r.n.data.found], [true, 'part-4.log', false])
})
