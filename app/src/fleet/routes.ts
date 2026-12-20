/**
 * HTTP routes for the fleet view: GET /fleet (page), GET /fleet.json (snapshot),
 * GET /fleet/jobs and /fleet/jobs.json (long jobs on every host),
 * POST /fleet/mode (switch efficient/live sampling for this server only).
 */
import * as fs from 'fs'
import * as http from 'http'
import * as path from 'path'
import { loadConfig, type FleetConfig, type FleetMode } from './config'
import { Sampler } from './sampler'
import { buildSnapshot, type FleetSnapshot } from './snapshot'
import { FLEET_HTML } from './page'
import { Jobs } from '../jobs/hosts'
import { JOBS_HTML } from '../jobs/page'

export const MODE_INTERVAL_S: Record<FleetMode, number> = { efficient: 10, live: 3 }

/** assets/ at the repo root; the bundle runs from app/dist. */
const ASSETS_DIR = path.join(__dirname, '..', '..', 'assets')

export interface Fleet {
  handle(req: http.IncomingMessage, res: http.ServerResponse): boolean
  dispose(): void
}

export function createFleet(overrides: Partial<FleetConfig> = {}): Fleet {
  let cfg = loadConfig(overrides)
  const sampler = new Sampler(MODE_INTERVAL_S[cfg.mode])
  sampler.start()
  let cache: { at: number; data: FleetSnapshot; body?: string } | undefined
  // Hosts are first read when the Jobs page is first asked for, so a process whose Jobs page nobody opens never contacts them.
  const jobs = new Jobs(cfg.hosts, () => fresh().data)

  /** Several open pages share one snapshot per second. */
  function fresh() {
    if (!cache || Date.now() - cache.at >= 1000) cache = { data: buildSnapshot(cfg, sampler.sample), at: Date.now() }
    return cache
  }

  function snapshot(): string {
    const c = fresh()
    return (c.body ??= JSON.stringify(c.data))
  }

  return {
    handle(req, res) {
      const url = (req.url || '/').split('?')[0]
      if (req.method === 'GET' && (url === '/fleet' || url === '/fleet/')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(FLEET_HTML)
        return true
      }
      if (req.method === 'GET' && url === '/fleet/jobs') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
        res.end(JOBS_HTML)
        return true
      }
      if (req.method === 'GET' && url === '/fleet/jobs.json') {
        jobs.snapshot().then(d => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(d))
        }, () => { res.writeHead(500); res.end('The jobs reading failed.') })
        return true
      }
      if (req.method === 'GET' && url === '/fleet.json') {
        let body: string
        try { body = snapshot() } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end(`Fleet snapshot failed: ${(err as Error).message}`)
          return true
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(body)
        return true
      }
      const icon = url.match(/^\/fleet\/(icon-192\.png|icon-512\.png|favicon\.ico)$/)
      if (req.method === 'GET' && icon) {
        // The icon carries no data; the caller serves it without the token.
        const file = icon[1] === 'favicon.ico' ? 'fleet.ico' : 'fleet-' + icon[1]
        const p = path.join(ASSETS_DIR, file)
        fs.readFile(p, (err, buf) => {
          if (err) { res.writeHead(404); res.end(); return }
          res.writeHead(200, { 'Content-Type': file.endsWith('.ico') ? 'image/x-icon' : 'image/png', 'Cache-Control': 'max-age=86400' })
          res.end(buf)
        })
        return true
      }
      if (req.method === 'GET' && url === '/fleet/heavy.json') {
        // Count only, for tools/heavy-queue.mjs. The caller (fleet-main) serves it without the token on 127.0.0.1 only.
        let body: string
        try {
          const s = JSON.parse(snapshot())
          const running = s.heavy.running as Array<{ queued: boolean }>
          const unqueued = running.filter(j => !j.queued).length
          // While the queue is on hold, report it full in "unqueued" so every queue
          // version (older waiters read only that field) keeps waiting.
          body = JSON.stringify({ limit: s.heavy.limit, queued: running.filter(j => j.queued).length, unqueued: s.heavy.hold ? 1000 : unqueued, unqueuedActual: unqueued, hold: s.heavy.hold ?? null })
        } catch { body = JSON.stringify({ limit: cfg.heavyLimit, queued: 0, unqueued: 0 }) }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(body)
        return true
      }
      if (req.method === 'POST' && url === '/fleet/mode') {
        // Same-origin only: a page on another site must not flip the sample rate.
        const origin = req.headers.origin
        if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}` && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
          res.writeHead(403); res.end('Forbidden'); return true
        }
        let raw = ''
        req.on('data', c => { raw += c; if (raw.length > 1024) req.destroy() })
        req.on('end', () => {
          let mode: FleetMode | undefined
          try { mode = JSON.parse(raw).mode } catch { /* */ }
          if (mode !== 'efficient' && mode !== 'live') { res.writeHead(400); res.end('mode must be efficient or live'); return }
          cfg = { ...cfg, mode }
          sampler.setInterval(MODE_INTERVAL_S[mode])
          cache = undefined
          res.writeHead(204); res.end()
        })
        return true
      }
      return false
    },
    dispose() { jobs.stop(); sampler.stop() },
  }
}
