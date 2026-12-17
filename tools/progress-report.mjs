#!/usr/bin/env node
// Report a long job's progress so the fleet view can show done / total / ETA.
//
//   node progress-report.mjs <name> <done> <total> [--unit items] [--item "<now on>"] [--chat local_<id>] [--state done]
//       Write one reading.
//   <stream> | node progress-report.mjs --pipe <name> [--unit bytes] [--chat local_<id>]
//       Read progress stream lines (KS|done|total|rate2s|rate60s|item|state)
//       from stdin and write a reading for each, passing the lines through to
//       stdout unchanged, so it can sit between a stream and the watch view.
//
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
    else if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i]
    else o.pos.push(argv[i])
  }
  return o
}

function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'job' }

function write(rec) {
  fs.mkdirSync(DIR, { recursive: true })
  const file = path.join(DIR, slug(rec.name) + '.json')
  fs.writeFileSync(file + '.tmp', JSON.stringify({ ...rec, updatedAt: Date.now() }))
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
} else {
  const [name, done, total] = o.pos
  if (!name || done === undefined || total === undefined) {
    console.error('Usage: progress-report.mjs <name> <done> <total> [--unit items] [--item text] [--chat local_<id>] [--state done]')
    process.exit(2)
  }
  write({ name, chat: o.chat, unit: o.unit, done: Number(done), total: Number(total), item: o.item, state: o.state })
}
