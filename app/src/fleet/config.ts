/**
 * Fleet view configuration.
 *
 * Machine-specific paths (section boards, decision folders, log files) live in
 * a local JSON file that is never committed: ~/.agent-flow/fleet.config.json,
 * or the path in AGENT_FLOW_FLEET_CONFIG. Every field is optional; the defaults
 * below work on any Windows PC running the Claude desktop app.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

export type FleetMode = 'efficient' | 'live'

export interface LogWatch {
  /** Label shown in the view. */
  name: string
  /** Absolute path of a log file whose last lines report progress. */
  path: string
  /** Optional chat id (local_...) that owns the job. */
  chat?: string
}

export interface HeavyPattern {
  /** Label, e.g. "next build". */
  kind: string
  /** Case-insensitive regular expression tested against the command line. */
  match: string
}

export interface FleetConfig {
  mode: FleetMode
  /** %APPDATA%/Claude: the desktop app's data folder. */
  desktopDir: string
  /** ~/.claude/projects: CLI transcripts. */
  projectsDir: string
  /** Folder of section boards (<slug>.md), each naming its section id and orchestrator. */
  boardsDir?: string
  /** Folder of decision cards (<id>.json). */
  decisionsDir?: string
  /** JSONL of answers to decision cards; last line per id wins, null choice = open again. */
  decisionsAnswers?: string
  /** Link to the page where the owner answers decisions. */
  decisionsUrl?: string
  /** Folder of progress status files (<name>.json), see tools/progress-report.mjs. */
  progressDir: string
  /** Log files to tail for done/total/ETA. */
  logWatches: LogWatch[]
  /** Folder the heavy-job queue keeps its tickets in, see tools/heavy-queue.mjs. */
  heavyDir: string
  /** Most heavy jobs at once across all chats. */
  heavyLimit: number
  /** Command-line patterns that mark a process as a heavy job. */
  heavyPatterns: HeavyPattern[]
  /** A process above this share of the whole CPU (percent) for two samples counts as heavy too. */
  heavyCpuPercent: number
  /** Folder of test-lane claims (lane-<n>.json), one JSON file per held lane. */
  lanesDir?: string
  /**
   * File holding the access token. When set, every request needs ?t=<token>, and the
   * host names in allowHosts are accepted besides 127.0.0.1 (for tailscale serve).
   * Without it the view answers on 127.0.0.1 only.
   */
  tokenFile?: string
  /** Extra Host header names to accept (only with a token), e.g. the machine's tailnet name. */
  allowHosts?: string[]
  /** Machines shown on the Jobs page, see docs/JOBS.md. Checked in jobs/hosts.ts. */
  hosts?: unknown
}

export const DEFAULT_HEAVY_PATTERNS: HeavyPattern[] = [
  { kind: 'next build', match: String.raw`next(\.js)?\s+build|build:test` },
  { kind: 'playwright', match: String.raw`playwright(\.cmd)?\s+test|@playwright[\\/]test` },
  { kind: 'preflight', match: String.raw`preflight\.mjs` },
  { kind: 'pgTAP', match: String.raw`supabase(\.exe)?\s+(db\s+test|test\s+db)|pg_prove` },
  { kind: 'benchmark', match: String.raw`\bbench(mark)?\b` },
  { kind: 'face matching', match: String.raw`insightface|face[-_]?(match|tag|group|frame|scan|detect)|tagger` },
  { kind: 'transcode', match: String.raw`ffmpeg|HandBrakeCLI` },
  { kind: 'model run', match: String.raw`onnxruntime|ctranslate2|llama-server|ollama\s+run` },
]

function defaultConfig(): FleetConfig {
  const home = os.homedir()
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  return {
    mode: 'efficient',
    desktopDir: path.join(appData, 'Claude'),
    projectsDir: path.join(home, '.claude', 'projects'),
    progressDir: path.join(home, '.agent-flow', 'progress'),
    logWatches: [],
    heavyDir: path.join(home, '.agent-flow', 'heavy'),
    heavyLimit: 2,
    heavyPatterns: DEFAULT_HEAVY_PATTERNS,
    heavyCpuPercent: 25,
  }
}

export function configPath(): string {
  return process.env.AGENT_FLOW_FLEET_CONFIG || path.join(os.homedir(), '.agent-flow', 'fleet.config.json')
}

export function loadConfig(overrides: Partial<FleetConfig> = {}): FleetConfig {
  const base = defaultConfig()
  let local: Partial<FleetConfig> = {}
  try {
    local = JSON.parse(fs.readFileSync(configPath(), 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`Fleet: could not read ${configPath()}: ${(err as Error).message}. Using defaults.`)
    }
  }
  return { ...base, ...local, ...overrides }
}
