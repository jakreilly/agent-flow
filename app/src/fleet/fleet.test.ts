import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { readTranscript, transcriptRanCommand } from './transcript'
import { readBoards, readDecisions, readProgress } from './sources'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-'))

function transcript(dir: string, entries: unknown[]): string {
  const file = path.join(dir, `${Math.random().toString(36).slice(2)}.jsonl`)
  fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n')
  return file
}

const ask = (id: string, q: string) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question: q }] } }] } })
const result = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } })

test('an open AskUserQuestion means the chat waits on the owner', () => {
  const s = readTranscript(transcript(tmp(), [ask('a1', 'Fork where?')]))
  assert.equal(s.waitKind, 'question')
  assert.equal(s.ownerQuestion, 'Fork where?')
})

test('an answered AskUserQuestion does not', () => {
  const s = readTranscript(transcript(tmp(), [ask('a1', 'Fork where?'), result('a1'), { type: 'system', subtype: 'stop_hook_summary' }]))
  assert.equal(s.ownerQuestion, undefined)
  assert.equal(s.turnEnded, true)
})

test('a typed owner message after the question also answers it', () => {
  const s = readTranscript(transcript(tmp(), [ask('a1', 'Fork where?'), { type: 'user', message: { content: 'just do the org' } }]))
  assert.equal(s.ownerQuestion, undefined)
})

test('a blocked wrap-up ask is a decision for the owner', () => {
  const wrap = { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'tool_use', id: 'w', name: 'mcp__ccd_turn__wrap_up', input: { ask: 'Commit it?', recap: 'r' } }] } }
  const s = readTranscript(transcript(tmp(), [wrap]))
  assert.equal(s.waitKind, 'decision')
  assert.equal(s.lastTool, 'wrap_up')
})

test('a pending tool call is an open turn', () => {
  const bash = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: {} }] } }
  const s = readTranscript(transcript(tmp(), [bash]))
  assert.equal(s.turnEnded, false)
  assert.equal(s.lastTool, 'Bash')
})

test('boards give section, orchestrator and open decision count', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'tools.md'), [
    '# Tools board', '', 'Section: Tools (`cg-11111111-2222-3333`). Orchestrator: "Master" (`local_aaaaaaaa-bbbb-cccc`), Opus.',
    '', '## Open owner decisions', '', '1. One', '2. Two', '   detail', '3. Three', '', '## Mailbox', '1. not a decision',
  ].join('\n'))
  fs.writeFileSync(path.join(dir, 'README.md'), 'Section: X (`cg-1`)')
  const [b, ...rest] = readBoards(dir)
  assert.equal(rest.length, 0)
  assert.equal(b.sectionId, 'cg-11111111-2222-3333')
  assert.equal(b.sectionName, 'Tools')
  assert.equal(b.orchestratorId, 'local_aaaaaaaa-bbbb-cccc')
  assert.equal(b.openDecisions, 3)
})

test('boards without a "Section:" label still give the section id', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'ops.md'), '# Ops\n\nOrchestrator: "Ops orchestrator" `local_99999999-0000-1111-2222-333333333333` (Opus). Section id `cg-44444444-5555-6666-7777-888888888888`.\n')
  const [b] = readBoards(dir)
  assert.equal(b.sectionId, 'cg-44444444-5555-6666-7777-888888888888')
  assert.equal(b.orchestratorId, 'local_99999999-0000-1111-2222-333333333333')
})

test('decision cards drop answered ones, and a cleared answer opens them again', () => {
  const dir = tmp()
  const cards = path.join(dir, 'cards')
  fs.mkdirSync(cards)
  for (const id of ['a', 'b', 'c']) fs.writeFileSync(path.join(cards, id + '.json'), JSON.stringify({ id, title: id.toUpperCase(), status: 'open', owner: 'local_abc123 (x)' }))
  const answers = path.join(dir, 'answers.jsonl')
  fs.writeFileSync(answers, [{ id: 'a', choice: 'yes' }, { id: 'b', choice: 'no' }, { id: 'b', choice: null }].map(x => JSON.stringify(x)).join('\n'))
  const open = readDecisions(cards, answers).map(c => c.id).sort()
  assert.deepEqual(open, ['b', 'c'])
  assert.equal(readDecisions(cards, answers)[0].ownerChat, 'local_abc123')
})

test('progress status files give an ETA from the reported rate', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ name: 'hash', done: 50, total: 150, rate60: 10, updatedAt: Date.now() }))
  const [p] = readProgress(dir, [])
  assert.equal(p.total, 150)
  assert.ok(p.etaAt && Math.abs(p.etaAt - (Date.now() + 10_000)) < 2000)
})

test('a status file with an ISO time is read too', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ name: 'a', done: 1, total: 2, updatedAt: new Date().toISOString() }))
  const [p] = readProgress(dir, [])
  assert.ok(Math.abs(Date.now() - p.updatedAt) < 60_000)
})

test('log tails give done of total', () => {
  const dir = tmp()
  const log = path.join(dir, 'run.log')
  fs.writeFileSync(log, 'start\nprocessed 1,200 / 4,000 files\nprocessed 1,300 / 4,000 files\n')
  const [p] = readProgress(path.join(dir, 'none'), [{ name: 'run', path: log }])
  assert.equal(p.done, 1300)
  assert.equal(p.total, 4000)
})

test('a job is matched to the chat that ran it, not to one that only printed it', () => {
  const dir = tmp()
  const cmd = '-I -u tools/bench/run_all.py --root C:/x run --cap 50'
  const ran = transcript(dir, [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'cd repo && python ' + cmd, run_in_background: true } }] } }])
  const printed = transcript(dir, [result('b'), { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c', content: 'python.exe ' + cmd }] } }])
  assert.equal(transcriptRanCommand(ran, cmd), true)
  assert.equal(transcriptRanCommand(printed, cmd), false)
})

// ─── Heavy-job counting (buildSnapshot) ───────────────────────────────────────
import { buildSnapshot } from './snapshot'
import { loadConfig } from './config'
import type { MachineSample, ProcSample } from './sampler'

function proc(pid: number, ppid: number, name: string, cmd: string, extra: Partial<ProcSample> = {}): ProcSample {
  return { pid, ppid, name, cmd, cpu: 0, memMB: 10, gpu: 0, isCli: false, isToolShell: false, startedAt: 1, ...extra }
}
function sampleOf(procs: ProcSample[], at = 1000): MachineSample {
  return { at, cores: 16, cpuTotal: 10, memUsedMB: 1, memTotalMB: 2, procs, sampleMs: 1 }
}
function fleetCfg(tickets: object[]) {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, 'heavy', 'tickets'), { recursive: true })
  tickets.forEach((t, i) => fs.writeFileSync(path.join(dir, 'heavy', 'tickets', `t${i}.json`), JSON.stringify(t)))
  return loadConfig({ desktopDir: path.join(dir, 'desk'), projectsDir: path.join(dir, 'projects'), heavyDir: path.join(dir, 'heavy'), progressDir: path.join(dir, 'progress'), boardsDir: undefined, decisionsDir: undefined, lanesDir: undefined })
}
// CLI 10 -> tool shell 11 -> ...
const base = [
  proc(10, 1, 'claude.exe', 'claude.exe --resume=x', { isCli: true }),
  proc(11, 10, 'bash.exe', 'bash -c "source shell-snapshots/s.sh && ..."', { isToolShell: true }),
  proc(21, 10, 'bash.exe', 'bash -c "source shell-snapshots/s.sh && ..."', { isToolShell: true }),
]

test('a waiting queue process is not a heavy job; a queued one counts once, as queued', () => {
  const procs = [
    ...base,
    // waiting: its own command line names the job
    proc(12, 11, 'node', 'node heavy-queue.mjs run --chat A --kind preflight -- node preflight.mjs'),
    // running through the queue: queue node 22 -> cmd.exe 23 -> node preflight 24
    proc(22, 21, 'node', 'node heavy-queue.mjs run --chat B --kind preflight -- node preflight.mjs'),
    proc(23, 22, 'cmd.exe', 'cmd /d /s /c "node preflight.mjs"'),
    proc(24, 23, 'node', 'node preflight.mjs', { cpu: 40 }),
  ]
  const cfg = fleetCfg([{ id: 'b', chat: 'B', kind: 'preflight', cmd: 'x', state: 'running', pid: 23, queuedAt: 1 }, { id: 'a', chat: 'A', kind: 'preflight', cmd: 'x', state: 'waiting', waiterPid: 12, queuedAt: 2 }])
  const s = buildSnapshot(cfg, sampleOf(procs))
  assert.equal(s.heavy.running.length, 1, JSON.stringify(s.heavy.running.map(j => [j.pid, j.kind, j.queued])))
  assert.equal(s.heavy.running[0].queued, true)
  assert.equal(s.heavy.running[0].cpu, 40)
})

test('workers of one claimed job are one heavy job', () => {
  const procs = [
    ...base,
    proc(30, 11, 'python', 'python run_job.py'), // launcher: matches no pattern
    proc(31, 30, 'python', 'python -m insightface worker', { cpu: 10 }),
    proc(32, 30, 'python', 'python -m insightface worker', { cpu: 10 }),
    proc(33, 30, 'python', 'python -m insightface worker', { cpu: 10 }),
  ]
  const cfg = fleetCfg([{ id: 'c', chat: 'C', kind: 'face matching', cmd: 'x', state: 'running', pid: 31, queuedAt: 1 }])
  const s = buildSnapshot(cfg, sampleOf(procs))
  assert.equal(s.heavy.running.length, 1, JSON.stringify(s.heavy.running.map(j => [j.pid, j.kind, j.queued])))
  assert.equal(s.heavy.running[0].queued, true)
  assert.equal(s.heavy.running[0].cpu, 30)
})

test('a CPU streak advances once per sample, not once per snapshot', () => {
  const procs = [...base, proc(40, 11, 'python', 'python crunch.py', { cpu: 60 })]
  const cfg = fleetCfg([])
  const one = sampleOf(procs, 5000)
  buildSnapshot(cfg, one)
  assert.equal(buildSnapshot(cfg, one).heavy.running.length, 0) // same sample read twice
  assert.equal(buildSnapshot(cfg, sampleOf(procs, 6000)).heavy.running.length, 1) // a second hot sample
})

test('a ticket whose pid was reused by another program holds no slot in the view', () => {
  const procs = [...base, proc(50, 11, 'msedge', 'msedge.exe --type=renderer', { startedAt: 9_000_000 })]
  const cfg = fleetCfg([{ id: 'r', chat: 'R', kind: 'preflight', cmd: 'x', state: 'running', pid: 50, pidId: { start: 'old', startMs: 1_000_000, image: 'node' }, queuedAt: 1 }])
  const s = buildSnapshot(cfg, sampleOf(procs, 7000))
  assert.equal(s.heavy.running.length, 0, JSON.stringify(s.heavy.running))
})

test('the view shows the queue hold', () => {
  const cfg = fleetCfg([])
  fs.writeFileSync(path.join(cfg.heavyDir, 'hold.json'), JSON.stringify({ reason: 'owner pause', at: '2026-12-17T20:00:00.000Z' }))
  const s = buildSnapshot(cfg, sampleOf(base, 8000))
  assert.equal(s.heavy.hold?.reason, 'owner pause')
})
