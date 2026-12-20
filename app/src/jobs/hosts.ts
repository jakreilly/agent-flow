/** Polls each host on its own clock and keeps the last reading, with the time of every read. */
import type { FleetSnapshot } from '../fleet/snapshot'
import { COLLECTORS, type Ctx } from './collectors'
import { RateBook } from './eta'
import { runAsks, type Ask, type PsReply } from './powershell'
import type { CollectorSpec, HostConfig, HostView, JobRow, JobsSnapshot, Reach, Reading } from './types'

/** With nobody on the page, hosts are read this often, so counts and speeds stay known at little cost. */
const QUIET_S = 300
const VIEW_FOR_MS = 10 * 60_000
const REACH_TYPES = ['local', 'ssh', 'http']

type Runner = (reach: Reach, asks: Ask[]) => Promise<PsReply>

interface Slot { spec: CollectorSpec; key: string; reading: Reading; readAt?: number; error?: string }

export function checkHosts(raw: unknown): { hosts: HostConfig[]; problems: string[] } {
  const hosts: HostConfig[] = [], problems: string[] = []
  if (raw === undefined) return { hosts, problems }
  if (!Array.isArray(raw)) return { hosts, problems: ['"hosts" in the config must be a list.'] }
  const known = (c: unknown): c is CollectorSpec => !!c && typeof c === 'object' && Object.prototype.hasOwnProperty.call(COLLECTORS, (c as CollectorSpec).type)
  for (const h of raw as HostConfig[]) {
    const id = h && typeof h === 'object' && typeof h.id === 'string' ? h.id : ''
    if (!id || typeof h.name !== 'string') { problems.push('A host needs an id and a name.'); continue }
    if (hosts.some(x => x.id === id)) { problems.push(`Host id "${id}" is used twice.`); continue }
    if (!h.reach || typeof h.reach !== 'object' || !REACH_TYPES.includes(h.reach.type)) { problems.push(`Host "${id}" needs reach.type ${REACH_TYPES.join(', ')}.`); continue }
    const list: unknown[] = Array.isArray(h.collectors) ? h.collectors : []
    for (const c of list) if (!known(c)) problems.push(`Host "${id}" names an unknown collector "${String((c as CollectorSpec | null)?.type)}".`)
    hosts.push({ ...h, collectors: list.filter(known) })
  }
  return { hosts, problems }
}

export class HostPoller {
  readonly pollS: number
  private slots: Slot[]
  private rates = new RateBook()
  private memory = new Map<string, unknown>()
  private busy = false
  private lastTry = 0
  private lastRead?: number
  private shellError?: string
  private costMs?: number
  private clock = { skew: 0, offsetMin: -new Date().getTimezoneOffset() }

  constructor(readonly host: HostConfig, private fleet?: () => FleetSnapshot, private run: Runner = runAsks) {
    // Never more than one read a minute on a remote host, whatever the config says.
    this.pollS = Math.max(host.reach.type === 'local' ? 15 : 60, Number(host.pollSeconds) || 60)
    this.slots = host.collectors.map((spec, i) => ({ spec, key: `${i}:${spec.type}`, reading: {} }))
  }

  private get connected() { return this.host.enabled !== false }

  due(now: number, viewed: boolean) {
    return this.connected && !this.busy && now - this.lastTry >= (viewed ? this.pollS : Math.max(this.pollS, QUIET_S)) * 1000
  }

  private async fill(slot: Slot, now: number, data?: unknown) {
    const ctx: Ctx = { now, hostNow: now + this.clock.skew, offsetMin: this.clock.offsetMin, rates: this.rates, memory: this.memory, fleet: this.fleet }
    try {
      slot.reading = await COLLECTORS[slot.spec.type].read(slot.spec, ctx, data, `${this.host.id}/${slot.key}`)
      slot.readAt = now
      slot.error = undefined
    } catch (e) { slot.error = (e as Error).message }
  }

  private async pollShell(slots: Slot[]) {
    const asks: Ask[] = [], asked: Slot[] = []
    for (const slot of slots) {
      try { asks.push(COLLECTORS[slot.spec.type].ask!(slot.spec, slot.key)); asked.push(slot) } catch (e) { slot.error = (e as Error).message }
    }
    if (!asks.length) return
    try {
      const reply = await this.run(this.host.reach, asks)
      const at = Date.now()
      this.clock = { skew: reply.at - at, offsetMin: reply.offsetMin }
      this.costMs = reply.cpuMs ?? reply.tookMs
      this.shellError = undefined
      this.lastRead = at
      for (const slot of asked) {
        const part = reply.r[slot.key]
        if (!part || part.error !== undefined) slot.error = part?.error || 'The host sent no answer for this part.'
        else await this.fill(slot, at, part.data ?? [])
      }
    } catch (e) {
      this.shellError = (e as Error).message
      for (const slot of asked) slot.error = this.shellError
    }
  }

  async poll(now = Date.now()) {
    if (this.busy || !this.connected) return
    this.busy = true
    this.lastTry = now
    try {
      const shell = this.slots.filter(x => COLLECTORS[x.spec.type].ask)
      const services = this.slots.filter(x => { const c = COLLECTORS[x.spec.type]; return !c.ask && !c.live && !c.stub })
      await Promise.all([this.pollShell(shell), ...services.map(async slot => {
        await this.fill(slot, Date.now())
        if (!slot.error && !shell.length) this.lastRead = slot.readAt
      })])
    } finally { this.busy = false }
  }

  async view(now: number): Promise<HostView> {
    const base = { id: this.host.id, name: this.host.name, reach: this.host.reach.type, note: this.host.note, pollSeconds: this.pollS }
    const status = (x: Slot) => ({ type: x.spec.type, ok: !x.error && !!x.readAt, error: x.error, readAt: x.readAt, stub: COLLECTORS[x.spec.type].stub })
    if (!this.connected) return { ...base, state: 'not-connected', facts: [], rows: [], collectors: this.slots.map(status) }
    await Promise.all(this.slots.filter(x => COLLECTORS[x.spec.type].live).map(x => this.fill(x, now)))

    const real = this.slots.filter(x => !COLLECTORS[x.spec.type].stub)
    const failed = real.filter(x => x.error)
    // A reading older than three polls is not "now", even if no read has failed yet.
    const tooOld = Math.max(3 * this.pollS, QUIET_S) * 1000 + 90_000
    const isOld = (x: Slot) => !!x.error || (x.readAt !== undefined && now - x.readAt > tooOld)
    const state: HostView['state'] =
      real.length && failed.length === real.length ? 'unreachable'
      : this.shellError && this.host.reach.type === 'ssh' ? 'unreachable'
      : failed.length ? 'partial'
      : !real.length || real.some(x => !x.readAt) ? 'pending'
      : real.some(isOld) ? 'stale' : 'ok'

    const rows = real.flatMap(x => (x.reading.rows ?? []).map((r): JobRow => isOld(x) ? {
      ...r, state: 'unknown', lastState: r.state, etaBasis: undefined,
      progress: r.progress && { ...r.progress, etaAt: undefined }, part: r.part && { ...r.part, etaAt: undefined },
    } : r))
    // A status row names its scheduled task: show the job once.
    const covered = new Set(rows.filter(r => r.kind !== 'scheduled task').flatMap(r => [r.task, ...(r.olderTasks ?? [])]))
    return {
      ...base, state,
      error: state === 'unreachable' && this.shellError ? this.shellError : [...new Set(failed.map(x => x.error))].join(' ') || undefined,
      lastReadAt: this.lastRead, lastTryAt: this.lastTry || undefined, costMs: this.costMs,
      machine: real.map(x => x.reading.machine).find(Boolean),
      facts: real.flatMap(x => {
        const facts = x.reading.facts ?? []
        if (!isOld(x)) return facts
        return facts.map(f => ({ label: f.label, value: `not known (last seen: ${f.value})`, warn: true }))
      }),
      rows: rows.filter(r => !(r.kind === 'scheduled task' && covered.has(r.name))),
      collectors: this.slots.map(status),
    }
  }
}

export class Jobs {
  private problems: string[]
  private pollers: HostPoller[]
  private timer?: NodeJS.Timeout
  private viewedAt = 0

  constructor(raw: unknown, fleet: () => FleetSnapshot, run?: Runner) {
    const { hosts, problems } = checkHosts(raw)
    this.problems = problems
    this.pollers = hosts.map(h => new HostPoller(h, fleet, run))
  }

  start() {
    if (this.timer) return
    this.tick()
    this.timer = setInterval(() => this.tick(), 5000)
    this.timer.unref()
  }

  stop() { clearInterval(this.timer); this.timer = undefined }

  private tick() {
    const now = Date.now()
    for (const p of this.pollers) if (p.due(now, now - this.viewedAt < VIEW_FOR_MS)) void p.poll(now)
  }

  async snapshot(): Promise<JobsSnapshot> {
    this.viewedAt = Date.now()
    if (!this.timer) this.start()
    this.tick()
    return { at: Date.now(), problems: this.problems, hosts: await Promise.all(this.pollers.map(p => p.view(Date.now()))) }
  }
}
