#!/usr/bin/env node
// Report a long job's progress so the fleet view can show done / total / ETA.
//
//   node progress-report.mjs <name> <done> <total> [--unit items] [--item "<now on>"] [--chat local_<id>] [--state done]
//       Write one reading.
//   node progress-report.mjs <name> --start [--total N] [--unit items] [--pid <job pid>] [--heartbeat <seconds>]
//   node progress-report.mjs <name> --finish
//   node progress-report.mjs <name> --fail "<reason>"
//       Mark the start, the end or a failure. They keep what the file already says.
//   <stream> | node progress-report.mjs --pipe <name> [--unit bytes] [--chat local_<id>]
//       Read progress stream lines (KS|done|total|rate2s|rate60s|item|state)
//       from stdin and write a reading for each, passing the lines through to
//       stdout unchanged, so it can sit between a stream and the watch view.
//
// The file format is the status-file convention in docs/JOBS.md.
// Readings go to PROGRESS_DIR (default ~/.agent-flow/progress/<name>.json).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

const DIR = process.env.PROGRESS_DIR || path.join(os.homedir(), '.agent-flow', 'progress')

function opts(argv) {
  const o = { pos: [] }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--pipe') o.pipe = true
    else if (argv[i] === '--start' || argv[i] === '--finish') o[argv[i].slice(2)] = true
    else if (argv[i] === '--fail' && (i + 1 >= argv.length || argv[i + 1].startsWith('--'))) o.fail = ''
    else if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i]
    else o.pos.push(argv[i])
  }
  return o
}

function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'job' }

const fileOf = name => path.join(DIR, slug(name) + '.json')

function previous(name) { try { return JSON.parse(fs.readFileSync(fileOf(name), 'utf8')) } catch { return {} } }

function write(rec) {
  fs.mkdirSync(DIR, { recursive: true })
  const file = fileOf(rec.name)
  fs.writeFileSync(file + '.tmp', JSON.stringify({ v: 1, ...rec, updatedAt: Date.now() }))
  fs.renameSync(file + '.tmp', file)
}

const o = opts(process.argv.slice(2))
if (o.pipe) {
  const name = o.pos[0]
  if (!name) { console.error('Usage: ... | progress-report.mjs --pipe <name>'); process.exit(2) }
  let last = 0
  readline.createInterface({ input: process.stdin }).on('line', line => {
    process.stdout.write(line + '\n')
    if (!line.startsWith('KS|')) return
    const f = line.split('|')
    const done = Number(f[1]), total = Number(f[2])
    if (!Number.isFinite(done) || !Number.isFinite(total)) return
    const ended = /end|done|pass|fail/i.test(f[6] ?? '')
    if (!ended && Date.now() - last < 2000) return
    last = Date.now()
    write({ name, chat: o.chat, unit: o.unit, done, total, rate60: Number(f[4]) || undefined, item: f[5] || undefined, state: f[6] || undefined })
  })
} else if (o.start || o.finish || o.fail !== undefined) {
  const name = o.pos[0]
  if (!name) { console.error('Usage: progress-report.mjs <name> --start | --finish | --fail "<reason>"'); process.exit(2) }
  const number = v => (v === undefined ? undefined : Number(v))
  if (o.start) {
    write({ name, chat: o.chat, unit: o.unit, state: 'running', startedAt: Date.now(), done: o.total ? 0 : undefined, total: number(o.total), pid: number(o.pid), heartbeatS: number(o.heartbeat) })
  } else {
    write({ ...previous(name), name, state: o.finish ? 'done' : 'failed', endedAt: Date.now(), error: o.fail || undefined })
  }
} else {
  const [name, done, total] = o.pos
  if (!name || done === undefined || total === undefined) {
    console.error('Usage: progress-report.mjs <name> <done> <total> [--unit items] [--item text] [--chat local_<id>] [--state done]')
    process.exit(2)
  }
  const before = previous(name)
  // A reading after an end belongs to a new run: only a live run keeps its start, pid and heartbeat.
  const keep = before.state === 'running' ? { startedAt: before.startedAt, pid: before.pid, heartbeatS: before.heartbeatS, unit: before.unit, chat: before.chat } : {}
  const given = Object.fromEntries(Object.entries({ chat: o.chat, unit: o.unit }).filter(([, v]) => v !== undefined))
  write({ ...keep, ...given, name, done: Number(done), total: Number(total), item: o.item, state: o.state ?? (before.state === 'running' ? 'running' : undefined) })
}
