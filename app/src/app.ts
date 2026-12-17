/**
 * Agent Flow — standalone web app for visualizing AI agent orchestration.
 *
 * Starts a local server that:
 *   1. Receives events from agent hooks
 *   2. Watches JSONL transcript files for active sessions
 *   3. Serves the visualizer UI and streams events via SSE
 *   4. Opens the browser automatically
 *
 * Usage: npx @agent-flow/app [--port <number>] [--no-open]
 */
import { parseArgs } from './args'
import { ensureSetup } from '../../scripts/setup'
import { startServer } from './server'

const args = parseArgs(process.argv.slice(2))

console.log('Agent Flow\n')

// Fork default: telemetry is opt-in. Set AGENT_FLOW_TELEMETRY=true to send it.
if (process.env.AGENT_FLOW_TELEMETRY === undefined) process.env.AGENT_FLOW_TELEMETRY = 'false'

// Fork default: never edit ~/.claude/settings.json unasked. Hooks only add
// lower latency; transcripts are watched either way. Opt in with --setup-hooks.
if (args.setupHooks) ensureSetup()
else console.log('Claude Code hooks: not installed by this run (pass --setup-hooks for lower latency).\n')

// Start the server
startServer({
  port: args.port,
  openBrowser: args.open,
  workspace: process.cwd(),
  verbose: args.verbose,
})
