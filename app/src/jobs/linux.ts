/**
 * The same asks as powershell.ts, for a Linux host (a NAS, a Raspberry Pi) over SSH.
 * One POSIX sh script per poll, sent on stdin to "sh -s": it reads, writes no file, and runs at the lowest CPU and disk priority.
 * Options go in as single-quoted strings, so none can become code. Each part prints between marker lines,
 * and file text is base64, so no output can fake a marker.
 */
import type { Ask, PsReply } from './powershell'

const MARK = '@@FLEET@@'

/** A string as one single-quoted sh word. */
export function q(v: unknown): string {
  return `'${String(v ?? '').replace(/'/g, `'\\''`)}'`
}

/** A path as a sh word, with a leading ~ meaning the login's home folder. */
export function qPath(p: string): string {
  if (p === '~') return '"$HOME"'
  if (p.startsWith('~/')) return `"$HOME"${q(p.slice(1))}`
  return q(p)
}

const dirOf = (p: string) => { const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : i === 0 ? '/' : '.' }
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1)

const HEAD = String.raw`
export LC_ALL=C
renice -n 19 $$ >/dev/null 2>&1; ionice -c 3 -p $$ >/dev/null 2>&1
b64() { base64 | tr -d '\n'; echo; }
part() { echo "@@FLEET@@ BEGIN $1 $2"; }
fin() { echo; echo "@@FLEET@@ END $1 $2 $3"; }
now=$(date +%s%3N 2>/dev/null); case "$now" in *N*|'') now=$(date +%s)000;; esac
echo "@@FLEET@@ AT $now $(date +%z)"
# A status file whose pid runs, and ran before the file was last written (else the pid was reused).
alive() { pid=$(tail -c 16384 "$1" | grep -o '"pid"[[:space:]]*:[[:space:]]*[0-9]*' | head -n 1 | grep -o '[0-9]*$'); if [ -z "$pid" ]; then echo -; elif [ -d "/proc/$pid" ] && [ "$(stat -c %Y "/proc/$pid" 2>/dev/null || echo 0)" -le $(( $2 + 5 )) ]; then echo 1; else echo 0; fi; }
`

const TAIL = String.raw`
part _ times; times; fin _ times 0
`

function section(key: string, name: string, cmd: string): string {
  return `part ${q(key)} ${name}\n( ${cmd} ) 2>&1\nfin ${q(key)} ${name} $?\n`
}

function askScript(a: Ask): string {
  const k = a.key
  switch (a.kind) {
    case 'machine':
      return section(k, 'stat', 'head -n 1 /proc/stat') + section(k, 'meminfo', 'cat /proc/meminfo') + section(k, 'uptime', 'cat /proc/uptime') +
        section(k, 'df', 'df -P -k -T 2>/dev/null || df -P -k')
    case 'mdstat':
      return section(k, 'mdstat', 'cat /proc/mdstat')
    case 'ps':
      return section(k, 'ps', 'ps -eo pid=,ppid=,etimes=,pcpu=,rss=,args=')
    case 'docker': {
      const fmt = q('{{.Names}}|{{.Image}}|{{.State}}|{{.Status}}')
      const run = `docker ps -a --no-trunc --format ${fmt}`
      // sudo only when the config says so: a refused sudo every minute would fill the host's auth log.
      return section(k, 'docker', `command -v docker >/dev/null 2>&1 || { echo 'There is no docker command.'; exit 3; }; ${a.sudo ? `sudo -n ${run}` : run}`)
    }
    case 'vms':
      return section(k, 'virsh', `command -v virsh >/dev/null 2>&1 || exit 3; virsh -r list --all`) +
        section(k, 'qemu', `ps -eo etimes=,args= | grep '[q]emu-system' || true`)
    case 'files': {
      if (typeof a.dir === 'string' && a.dir) {
        const d = qPath(a.dir)
        return section(k, 'dir', `if [ ! -d ${d} ]; then echo NOTFOUND; exit 0; fi; find ${d} -maxdepth 1 -type f -name '*.json' -mtime -7 -printf '%T@ %p\\n' | sort -rn | head -n 50 | while read -r t f; do mt=\${t%.*}; echo "FILE $mt $(alive "$f" "$mt") $(printf %s "\${f##*/}" | b64)"; tail -c 16384 "$f" | b64; done`)
      }
      const f = qPath(String(a.path ?? ''))
      let s = section(k, 'file', `if [ ! -f ${f} ]; then echo NOTFOUND; exit 0; fi; echo "SIZE $(stat -c '%s %Y' ${f})"; tail -c 262144 ${f} | b64`)
      if (typeof a.detail === 'string' && a.detail) {
        const p = String(a.detail)
        s += section(k, 'detail', `n=$(find ${qPath(dirOf(p))} -maxdepth 1 -type f -name ${q(baseOf(p))} -printf '%T@ %p\\n' 2>/dev/null | sort -rn | head -n 1 | cut -d ' ' -f 2-); [ -n "$n" ] || exit 0; printf %s "\${n##*/}" | b64; tail -c 8192 "$n" | b64`)
      }
      return s
    }
    default:
      return section(k, 'error', `echo 'This host has no ${String(a.kind).replace(/[^a-z-]/g, '')} reading.'; exit 3`)
  }
}

export function buildShScript(asks: Ask[]): string {
  return HEAD + asks.map(askScript).join('') + TAIL
}

interface Sections { at?: number; offsetMin?: number; parts: Map<string, { text: string; code: number }> }

export function splitSections(stdout: string): Sections {
  const out: Sections = { parts: new Map() }
  let open: { id: string; lines: string[] } | undefined
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(MARK + ' ')) { open?.lines.push(line); continue }
    const w = line.slice(MARK.length + 1).split(' ')
    if (w[0] === 'AT') {
      out.at = Number(w[1])
      const z = /^([+-])(\d{2})(\d{2})$/.exec(w[2] ?? '')
      if (z) out.offsetMin = (z[1] === '-' ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3]))
    } else if (w[0] === 'BEGIN') open = { id: `${w[1]} ${w[2]}`, lines: [] }
    else if (w[0] === 'END' && open && open.id === `${w[1]} ${w[2]}`) {
      out.parts.set(open.id, { text: open.lines.join('\n').replace(/\n$/, ''), code: Number(w[3]) })
      open = undefined
    }
  }
  return out
}

const unb64 = (s: string) => Buffer.from(s.trim(), 'base64').toString('utf8')

/** Sum of the four times the shell's "times" prints, in ms. */
export function timesMs(text: string): number | undefined {
  let ms = 0, n = 0
  for (const m of text.matchAll(/(\d+)m([\d.]+)s/g)) { ms += Number(m[1]) * 60_000 + Number(m[2]) * 1000; n++ }
  return n ? Math.round(ms) : undefined
}

/** Real file systems, once per device: a NAS mounts the same volume in several places. */
export function drivesOf(df: string) {
  const seen = new Set<string>(), drives: Array<{ name: string; label?: string; free: number; size: number }> = []
  const skip = /^(tmpfs|devtmpfs|overlay|squashfs|proc|sysfs|cgroup2?|efivarfs|ramfs|fuse\..*|nsfs)$/
  for (const line of df.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/)
    const typed = f.length >= 7
    const [dev, type] = typed ? [f[0], f[1]] : [f[0], '']
    const size = Number(typed ? f[2] : f[1]) * 1024, free = Number(typed ? f[4] : f[3]) * 1024, mount = f.slice(typed ? 6 : 5).join(' ')
    if (!mount || !Number.isFinite(size) || size < 1024 ** 3 || skip.test(type) || /^\/(run|dev|sys|proc|boot|snap)(\/|$)|\/docker\//.test(mount) || seen.has(dev)) continue
    seen.add(dev)
    drives.push({ name: mount, free, size })
  }
  return drives
}

function machineData(s: Sections, k: string) {
  const get = (n: string) => s.parts.get(`${k} ${n}`)
  const stat = get('stat'), mem = get('meminfo')
  if (!stat || stat.code !== 0 || !mem || mem.code !== 0) throw new Error((stat?.text || mem?.text || 'The machine reading failed.').slice(0, 200))
  const c = stat.text.trim().split(/\s+/).slice(1).map(Number)
  const idle = (c[3] || 0) + (c[4] || 0), total = c.slice(0, 8).reduce((a, b) => a + (b || 0), 0)
  const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(mem.text)?.[1])
  const up = Number(get('uptime')?.text.trim().split(/\s+/)[0])
  return {
    // The same differencing as on Windows: jiffies in place of 100 ns ticks.
    idle100ns: String(idle), stamp100ns: String(total),
    memTotalKB: kb('MemTotal'), memFreeKB: kb('MemAvailable') || kb('MemFree'),
    bootAt: s.at && Number.isFinite(up) ? Math.round(s.at - up * 1000) : undefined,
    drives: drivesOf(get('df')?.text ?? ''),
  }
}

function filesData(s: Sections, k: string) {
  const dir = s.parts.get(`${k} dir`)
  if (dir) {
    if (dir.code !== 0) throw new Error(dir.text.slice(0, 200) || 'The folder could not be read.')
    if (dir.text.trim() === 'NOTFOUND') return { found: false, files: [] }
    const files = [], lines = dir.text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const m = /^FILE (\d+) (1|0|-) (\S*)$/.exec(lines[i])
      if (!m) continue
      files.push({ name: unb64(m[3]), mtime: Number(m[1]) * 1000, pidAlive: m[2] === '-' ? null : m[2] === '1', text: unb64(lines[i + 1] ?? '') })
      i++
    }
    return { found: true, files }
  }
  const f = s.parts.get(`${k} file`)
  if (!f) throw new Error('The host sent no answer for this part.')
  if (f.code !== 0) throw new Error(f.text.slice(0, 200) || 'The file could not be read.')
  if (f.text.trim() === 'NOTFOUND') return { found: false }
  const [head, body = ''] = f.text.split('\n')
  const m = /^SIZE (\d+) (\d+)$/.exec(head)
  const d: Record<string, unknown> = { found: true, text: unb64(body), cut: m ? Number(m[1]) > 262144 : false, mtime: m ? Number(m[2]) * 1000 : undefined }
  const det = s.parts.get(`${k} detail`)
  if (det && det.code === 0 && det.text.trim()) { const [n, t = ''] = det.text.split('\n'); d.detail = { name: unb64(n), text: unb64(t) } }
  return d
}

function plain(s: Sections, k: string, name: string, optional = false) {
  const p = s.parts.get(`${k} ${name}`)
  if (!p) throw new Error('The host sent no answer for this part.')
  if (p.code === 3 && optional) return undefined
  if (p.code !== 0) throw new Error(p.text.trim().split('\n').slice(-2).join(' ').slice(0, 200) || `The ${name} reading failed.`)
  return p.text
}

/** The reply in the shape the PowerShell script gives, so the collectors read both alike. */
export function parseShReply(stdout: string, asks: Ask[], tookMs: number): PsReply | undefined {
  const s = splitSections(stdout)
  if (s.at === undefined || !Number.isFinite(s.at)) return undefined
  const r: PsReply['r'] = {}
  for (const a of asks) {
    try {
      const k = a.key
      r[k] = {
        data: a.kind === 'machine' ? machineData(s, k)
          : a.kind === 'files' ? filesData(s, k)
          : a.kind === 'vms' ? { virsh: plain(s, k, 'virsh', true), qemu: plain(s, k, 'qemu') }
          : a.kind === 'ps' || a.kind === 'docker' || a.kind === 'mdstat' ? plain(s, k, a.kind)
          : plain(s, k, 'error'),
      }
    } catch (e) { r[a.key] = { error: (e as Error).message } }
  }
  return { at: s.at, offsetMin: s.offsetMin ?? 0, tookMs, cpuMs: timesMs(s.parts.get('_ times')?.text ?? ''), r }
}
