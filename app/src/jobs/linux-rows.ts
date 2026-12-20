/** Rows from Linux readings: RAID, containers, virtual machines, CI runners and long processes. */
import type { Fact, JobRow, JobState, Reading } from './types'

const re = (v: unknown) => { try { return typeof v === 'string' && v ? new RegExp(v, 'i') : undefined } catch { throw new Error(`"${String(v)}" is not a valid regular expression.`) } }
const pick = (name: string, include?: RegExp, exclude?: RegExp) => (!include || include.test(name)) && !exclude?.test(name)

// ─── RAID (/proc/mdstat) ─────────────────────────────────────────────────────

export function raidReading(text: string, now: number): Reading {
  const rows: JobRow[] = [], facts: Fact[] = []
  const blocks = text.split(/\n(?=md\d+\s*:)/).filter(b => /^md\d+\s*:/.test(b))
  for (const b of blocks) {
    const name = /^(md\d+)/.exec(b)![1]
    const level = /\b(raid\d+|linear)\b/.exec(b)?.[1] ?? 'array'
    const disks = /\[(\d+)\/(\d+)\]\s*\[([U_]+)\]/.exec(b)
    const degraded = !!disks && Number(disks[2]) < Number(disks[1])
    const act = /\b(resync|recovery|reshape|check|repair)\s*=\s*([\d.]+)%\s*\((\d+)\/(\d+)\)(?:\s*finish=([\d.]+)min)?(?:\s*speed=(\d+)K\/sec)?/.exec(b)
    const pending = /\b(resync|recovery|reshape|check)\s*=\s*(PENDING|DELAYED)/i.exec(b)
    facts.push({ label: `RAID ${name}`, value: `${level}${disks ? `, ${disks[2]} of ${disks[1]} disks` : ''}${degraded ? ', degraded' : ''}${act ? `, ${act[1]} ${act[2]}%` : ''}`, warn: degraded })
    if (act) {
      const done = Number(act[3]), total = Number(act[4])
      rows.push({
        id: `raid:${name}`, name: `RAID ${name} ${act[1]}`, kind: 'raid', state: 'running', readAt: now,
        detail: `${level}${degraded ? ', degraded until it ends' : ''}${act[6] ? `, ${Math.round(Number(act[6]) / 1024)} MB/s` : ''}.`,
        progress: { done: Math.round((done / total) * 1000) / 10, total: 100, unit: '%', etaAt: act[5] ? now + Number(act[5]) * 60_000 : undefined },
      })
    } else if (pending) {
      rows.push({ id: `raid:${name}`, name: `RAID ${name} ${pending[1]}`, kind: 'raid', state: 'waiting', detail: `The ${pending[1]} waits to start.`, readAt: now })
    } else if (degraded) {
      rows.push({ id: `raid:${name}`, name: `RAID ${name}`, kind: 'raid', state: 'failed', detail: `Degraded: ${disks![2]} of ${disks![1]} disks work, and no rebuild runs.`, readAt: now })
    }
  }
  if (!blocks.length) facts.push({ label: 'RAID', value: 'no md arrays' })
  return { rows, facts }
}

// ─── Containers (docker ps -a) ───────────────────────────────────────────────

const UNITS: Record<string, number> = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6, year: 31536e6 }

/** "3 hours ago", "About a minute ago": a rough time, as docker gives no exact one in this list. */
export function agoMs(text: string): number | undefined {
  const m = /(an?|about an?|\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i.exec(text)
  if (!m) return /less than a second ago/i.test(text) ? 0 : undefined
  const n = /^\d+$/.test(m[1]) ? Number(m[1]) : 1
  return n * UNITS[m[2].toLowerCase()]
}

/** For "Up 3 hours": how long it has run. */
function upMs(status: string): number | undefined {
  const m = /^Up\s+(.*?)(?:\s+\(.*\))?$/i.exec(status)
  return m ? agoMs(`${m[1]} ago`) : undefined
}

export function containerRows(text: string, spec: Record<string, unknown>, now: number): Reading {
  const include = re(spec.include), exclude = re(spec.exclude)
  const rows: JobRow[] = []
  let up = 0, down = 0
  for (const line of text.split('\n')) {
    const [name, image, st, ...rest] = line.split('|')
    const status = rest.join('|')
    if (!name || !st || !pick(name, include, exclude)) continue
    const s = st.toLowerCase()
    let state: JobState, detail = status
    const exit = /^Exited \((-?\d+)\)/i.exec(status)
    if (s === 'running' && /\(unhealthy\)/i.test(status)) { state = 'failed'; detail = `Unhealthy. ${status}` }
    else if (s === 'running') state = 'running'
    else if (s === 'restarting') { state = 'failed'; detail = `It keeps restarting. ${status}` }
    else if (s === 'paused') state = 'paused'
    else if (s === 'exited') state = exit && exit[1] !== '0' ? 'failed' : 'done'
    else if (s === 'dead') state = 'failed'
    else state = 'idle'
    if (state === 'running' || state === 'paused') up++; else down++
    const ago = exit ? agoMs(status) : undefined
    const ran = state === 'running' ? upMs(status) : undefined
    rows.push({
      id: `ctr:${name}`, name, kind: `container (${image})`, state, detail, service: true, readAt: now,
      startedAt: ran !== undefined ? now - ran : undefined, endedAt: ago !== undefined ? now - ago : undefined,
    })
  }
  return { rows, facts: [{ label: 'Containers', value: `${up} running, ${down} stopped`, warn: rows.some(r => r.state === 'failed') }] }
}

// ─── Virtual machines ────────────────────────────────────────────────────────

const VM_STATES: Record<string, JobState> = { running: 'running', idle: 'running', paused: 'paused', 'in shutdown': 'running', 'shut off': 'off', crashed: 'failed', pmsuspended: 'paused' }

export function vmRows(d: { virsh?: string; qemu: string }, now: number): Reading {
  const rows: JobRow[] = []
  if (d.virsh !== undefined) {
    for (const line of d.virsh.split('\n')) {
      const m = /^\s*(\d+|-)\s+(\S+)\s+(.+?)\s*$/.exec(line)
      if (!m || m[2] === 'Name') continue
      rows.push({ id: `vm:${m[2]}`, name: m[2], kind: 'virtual machine', state: VM_STATES[m[3].toLowerCase()] ?? 'unknown', detail: m[3], service: true, readAt: now })
    }
  } else {
    // No virsh for this login: the QEMU processes still name their guests.
    for (const line of d.qemu.split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line)
      if (!m) continue
      const name = /-name\s+(?:guest=)?([^,\s]+)/.exec(m[2])?.[1] ?? 'unnamed guest'
      rows.push({ id: `vm:${name}`, name, kind: 'virtual machine', state: 'running', service: true, startedAt: now - Number(m[1]) * 1000, readAt: now })
    }
  }
  const on = rows.filter(r => r.state === 'running').length
  return { rows, facts: [{ label: 'Virtual machines', value: rows.length ? `${on} of ${rows.length} running` : 'none', warn: rows.some(r => r.state === 'failed') }] }
}

// ─── Processes (ps -eo pid,ppid,etimes,pcpu,rss,args) ────────────────────────

export interface Proc { pid: number; ppid: number; ageS: number; cpu: number; rssKB: number; args: string }

export function parsePs(text: string): Proc[] {
  const out: Proc[] = []
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line)
    if (m) out.push({ pid: +m[1], ppid: +m[2], ageS: +m[3], cpu: +m[4], rssKB: +m[5], args: m[6] })
  }
  return out
}

const program = (args: string) => {
  const first = args.startsWith('[') ? args : args.split(/\s+/)[0]
  return first.slice(first.lastIndexOf('/') + 1) || args
}

const RUNNER_LISTENER = String.raw`Runner\.Listener|\bact_runner\b.*\bdaemon\b|\bgitlab-runner\b.*\brun\b|\bforgejo-runner\b.*\bdaemon\b`
const RUNNER_JOB = String.raw`Runner\.Worker|\bgitlab-runner\b.*\bbuild\b`

/** Self-hosted CI runners: a listener waits for work, a worker runs one job. They are seen also when they run in a container. */
export function runnerRows(procs: Proc[], spec: Record<string, unknown>, now: number): Reading {
  const listener = re(spec.listener) ?? new RegExp(RUNNER_LISTENER, 'i'), worker = re(spec.worker) ?? new RegExp(RUNNER_JOB, 'i')
  const ls = procs.filter(p => listener.test(p.args)), ws = procs.filter(p => worker.test(p.args))
  const rows: JobRow[] = [
    ...ls.map((p, i) => ({ id: `runner:${i}`, name: `CI runner ${i + 1} (${program(p.args)})`, kind: 'CI runner', state: 'running' as const, service: true, detail: ws.length ? 'Online, running a job.' : 'Online, waiting for a job.', startedAt: now - p.ageS * 1000, readAt: now })),
    ...ws.map(p => ({ id: `ci-job:${p.pid}`, name: 'CI job', kind: 'CI runner job', state: 'running' as const, detail: `${program(p.args)}: ${p.cpu.toFixed(0)}% CPU on average, ${(p.rssKB / 1048576).toFixed(1)} GB RAM.`, startedAt: now - p.ageS * 1000, readAt: now })),
  ]
  return { rows, facts: [{ label: 'CI runners', value: ls.length ? `${ls.length} online, ${ws.length} job${ws.length === 1 ? '' : 's'} running` : 'none online' }] }
}

/**
 * Processes that have run long and use CPU, or that match names. Only the program name is shown unless
 * showArgs is true: command lines can hold tokens.
 */
export function longProcessRows(procs: Proc[], spec: Record<string, unknown>, now: number): Reading {
  const names = re(spec.names), exclude = re(spec.exclude)
  const minS = (Number(spec.minMinutes) || 30) * 60, minCpu = Number(spec.minCpu) || 20, max = Number(spec.max) || 10
  const found = procs
    .filter(p => !p.args.startsWith('[') && !exclude?.test(p.args) && p.ageS >= minS && (names ? names.test(p.args) : p.cpu >= minCpu))
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, max)
  return {
    rows: found.map(p => ({
      id: `proc:${p.pid}`, name: spec.showArgs === true ? p.args.slice(0, 160) : program(p.args), kind: 'long process', state: 'running' as const,
      detail: `${p.cpu.toFixed(0)}% CPU on average since it started, ${(p.rssKB / 1048576).toFixed(1)} GB RAM, pid ${p.pid}.`,
      startedAt: now - p.ageS * 1000, readAt: now,
    })),
  }
}
