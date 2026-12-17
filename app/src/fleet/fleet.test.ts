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
