/**
 * Agent Flow fleet view on its own: every chat, its state, what it uses, the
 * heavy-job queue and job ETAs. Reads files and process counters only; it never
 * installs hooks, never changes Claude Code settings and sends nothing off the PC.
 *
 * Usage: node app/dist/fleet.js [--port 4321] [--mode efficient|live]
 */
import * as http from 'http'
import { createFleet } from './fleet/routes'
import { isLoopbackHost } from '../../extension/src/request-guard'
import { configPath, type FleetMode } from './fleet/config'

let port = 4321
let mode: FleetMode | undefined
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  if ((argv[i] === '--port' || argv[i] === '-p') && argv[i + 1]) port = Number(argv[++i])
  else if (argv[i] === '--mode' && argv[i + 1]) {
    const m = argv[++i]
    if (m === 'efficient' || m === 'live') mode = m
  } else if (argv[i] === '--help' || argv[i] === '-h') {
    console.log('Usage: agent-flow-fleet [--port 4321] [--mode efficient|live]\nConfig: ' + configPath())
    process.exit(0)
  }
}

const fleet = createFleet(mode ? { mode } : {})
const server = http.createServer((req, res) => {
  if (!isLoopbackHost(req.headers.host)) { res.writeHead(403); res.end('Forbidden'); return }
  if (req.url === '/' || req.url === '') { res.writeHead(302, { Location: '/fleet' }); res.end(); return }
  if (fleet.handle(req, res)) return
  res.writeHead(404); res.end('Not found')
})
server.on('error', err => { console.error(`Fleet: ${err.message}`); process.exit(1) })
server.listen(port, '127.0.0.1', () => {
  console.log(`Agent Flow fleet view: http://127.0.0.1:${port}/fleet`)
  console.log(`Config: ${configPath()}`)
})
const stop = () => { fleet.dispose(); server.close(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
