/** Shapes for the Jobs view: hosts, how to reach them, what to collect, and the rows shown. */

export type Reach =
  | { type: 'local' }
  /** SSH with key login only. os windows (the default): the login shell is Windows PowerShell. os linux: any host with sh. */
  | { type: 'ssh'; target: string; keyFile?: string; port?: number; os?: 'windows' | 'linux' }
  /** No shell: every collector talks to a service API by its own url. */
  | { type: 'http' }

export interface CollectorSpec { type: string; [option: string]: unknown }

export interface HostConfig {
  id: string
  name: string
  reach: Reach
  /** Seconds between polls while someone looks at the page. At least 60 for a remote host. */
  pollSeconds?: number
  /** false: listed as "not connected yet" and never contacted. */
  enabled?: boolean
  note?: string
  collectors: CollectorSpec[]
}

export type JobState =
  | 'running' | 'waiting' | 'paused' | 'scheduled' | 'done' | 'idle' | 'off'
  /** Ended with an error. */
  | 'failed'
  /** The status says running, but its process or task is gone. */
  | 'stopped'
  /** Says running, but has shown no change for too long. */
  | 'silent'
  /** The last read failed: lastState holds what was seen before. */
  | 'unknown'

export interface Progress {
  done: number
  total: number
  unit?: string
  label?: string
  etaAt?: number
  /** Units per second, measured. */
  rate?: number
}

export interface JobRow {
  id: string
  name: string
  kind: string
  state: JobState
  lastState?: JobState
  detail?: string
  progress?: Progress
  /** Progress inside the current part, when a job has parts. */
  part?: Progress
  /** How the ETA was worked out, in words. */
  etaBasis?: string
  startedAt?: number
  endedAt?: number
  /** Last time the job itself wrote something. */
  updatedAt?: number
  lastRunAt?: number
  nextRunAt?: number
  chat?: string
  /** A scheduled task this row already covers, so it is not shown twice. */
  task?: string
  /** Older tasks of the same job, covered by this row too. */
  olderTasks?: string[]
  /** Always on (a server), not a job. */
  service?: boolean
  readAt: number
}

export interface Fact { label: string; value: string; warn?: boolean }

export interface Machine {
  /** Average since the read before; undefined until the second read. */
  cpu?: number
  memUsedMB: number
  memTotalMB: number
  bootAt?: number
  gpu?: { name: string; util: number; memUsedMB: number; memTotalMB: number; tempC?: number }
  drives: Array<{ name: string; label?: string; freeGB: number; totalGB: number }>
  readAt: number
}

export interface Reading { rows?: JobRow[]; facts?: Fact[]; machine?: Machine }

export interface CollectorStatus { type: string; ok: boolean; error?: string; readAt?: number; stub?: boolean }

export interface HostView {
  id: string
  name: string
  reach: Reach['type']
  state: 'ok' | 'partial' | 'unreachable' | 'stale' | 'pending' | 'not-connected'
  error?: string
  note?: string
  lastReadAt?: number
  lastTryAt?: number
  pollSeconds: number
  /** CPU time the host spent on the last read, ms. */
  costMs?: number
  machine?: Machine
  facts: Fact[]
  rows: JobRow[]
  collectors: CollectorStatus[]
}

export interface JobsSnapshot { at: number; problems: string[]; hosts: HostView[] }
