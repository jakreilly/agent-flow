/**
 * Agent Flow fleet view on its own: every chat, its state, what it uses, the
 * heavy-job queue and job ETAs. Reads files and process counters only; it never
 * installs hooks, never changes Claude Code settings and sends nothing off the PC.
 *
 * Usage: node app/dist/fleet.js [--port 4321] [--mode efficient|live] [--token-file F] [--hosts a,b]
 *
 * With a token file, every request needs ?t=<token> (the page passes it on), and
 * the host names in --hosts (or FLEET_HOSTS, or allowHosts in the config) are
 * accepted besides 127.0.0.1, so tailscale serve can proxy it. Without one, it
 * answers on 127.0.0.1 only. The token is never printed or logged.
 */
import * as fs from 'fs'
import * as http from 'http'
import { timingSafeEqual } from 'crypto'
import { createFleet } from './fleet/routes'
import { isLoopbackHost } from '../../extension/src/request-guard'
import { configPath, loadConfig, type FleetMode } from './fleet/config'

let port = 4321
let mode: FleetMode | undefined
let tokenFile: string | undefined
let hostsArg: string | undefined
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  if ((argv[i] === '--port' || argv[i] === '-p') && argv[i + 1]) port = Number(argv[++i])
  else if (argv[i] === '--token-file' && argv[i + 1]) tokenFile = argv[++i]
  else if (argv[i] === '--hosts' && argv[i + 1]) hostsArg = argv[++i]
  else if (argv[i] === '--mode' && argv[i + 1]) {
    const m = argv[++i]
    if (m === 'efficient' || m === 'live') mode = m
  } else if (argv[i] === '--help' || argv[i] === '-h') {
    console.log('Usage: agent-flow-fleet [--port 4321] [--mode efficient|live] [--token-file F] [--hosts a,b]\nConfig: ' + configPath())
    process.exit(0)
  }
}

const cfg = loadConfig(mode ? { mode } : {})
tokenFile = tokenFile ?? cfg.tokenFile
let token: string | undefined
if (tokenFile) {
  try { token = fs.readFileSync(tokenFile, 'utf8').trim() } catch (err) {
    console.error(`Fleet: cannot read the token file ${tokenFile}: ${(err as Error).message}`)
    process.exit(1)
  }
  if (!token || token.length < 16) { console.error(`Fleet: the token in ${tokenFile} is too short.`); process.exit(1) }
}
const extraHosts = new Set(
  token ? [...(hostsArg ?? process.env.FLEET_HOSTS ?? '').split(','), ...(cfg.allowHosts ?? [])].map(h => h.trim().toLowerCase()).filter(Boolean) : [],
)
const hostOk = (host: string | undefined) => isLoopbackHost(host) || (!!host && extraHosts.has(host.replace(/:\d+$/, '').toLowerCase()))
const tokenOk = (given: string | null) => {
  if (!token) return true
  if (typeof given !== 'string' || given.length !== token.length) return false
  return timingSafeEqual(Buffer.from(given), Buffer.from(token))
}

const fleet = createFleet(mode ? { mode } : {})
const server = http.createServer((req, res) => {
  if (!hostOk(req.headers.host)) { res.writeHead(403); res.end('Forbidden'); return }
  const u = new URL(req.url || '/', 'http://local')
  // The heavy-job count for tools/heavy-queue.mjs: numbers only, 127.0.0.1 only, no token.
  if (u.pathname === '/fleet/heavy.json' && isLoopbackHost(req.headers.host)) { fleet.handle(req, res); return }
  // Icons carry no data: they load without the token (a Home Screen icon fetch has none).
  if (/^\/fleet\/(icon-192\.png|icon-512\.png|favicon\.ico)$/.test(u.pathname)) { fleet.handle(req, res); return }
  if (!tokenOk(u.searchParams.get('t'))) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('Forbidden: open the link with its token.'); return }
  if (u.pathname === '/' || u.pathname === '') { res.writeHead(302, { Location: '/fleet' + u.search }); res.end(); return }
  if (fleet.handle(req, res)) return
  res.writeHead(404); res.end('Not found')
})
server.on('error', err => { console.error(`Fleet: ${err.message}`); process.exit(1) })
server.listen(port, '127.0.0.1', () => {
  console.log(`Agent Flow fleet view on http://127.0.0.1:${port}/fleet${token ? ' (token required; token file ' + tokenFile + ')' : ''}`)
  if (extraHosts.size) console.log(`Also accepts host names: ${[...extraHosts].join(', ')}`)
  console.log(`Config: ${configPath()}`)
})
const stop = () => { fleet.dispose(); server.close(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
