/** The Jobs page: what runs on which machine. One self-contained HTML document, phone first. */
export const JOBS_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Agent Flow: jobs</title>
<link rel="icon" type="image/png" href="/fleet/icon-192.png">
<link rel="apple-touch-icon" href="/fleet/icon-192.png">
<meta name="apple-mobile-web-app-title" content="Jobs">
<style>
:root { --bg:#0b0d12; --card:#141821; --line:#232938; --text:#e6e9ef; --dim:#9aa2b5; --ok:#3ecf8e; --work:#4ea1ff; --job:#b58cff; --wait:#ffb547; --bad:#ff7a7a; }
* { box-sizing:border-box; }
html, body { overflow-x:hidden; }
body { margin:0; background:var(--bg); color:var(--text); font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; padding:env(safe-area-inset-top) 0 40px; }
header { position:sticky; top:0; z-index:2; background:rgba(11,13,18,.96); border-bottom:1px solid var(--line); padding:8px 14px; }
.top { display:flex; gap:8px; align-items:center; justify-content:space-between; }
nav { display:flex; gap:4px; }
nav a { color:var(--dim); text-decoration:none; padding:0 12px; min-height:44px; display:flex; align-items:center; border-bottom:2px solid transparent; font-weight:600; }
nav a.on { color:var(--text); border-color:var(--work); }
#ago { font-size:12px; color:var(--dim); text-align:right; }
#sum { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
#sum a { color:var(--text); text-decoration:none; border:1px solid var(--line); border-radius:8px; padding:0 12px; min-height:44px; display:flex; align-items:center; gap:8px; background:var(--card); }
main { padding:12px; display:grid; gap:12px; grid-template-columns:minmax(0,1fr); max-width:1400px; margin:0 auto; }
@media (min-width:900px) { main { grid-template-columns:repeat(2,minmax(0,1fr)); align-items:start; } .wide { grid-column:1 / -1; } }
section { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; min-width:0; scroll-margin-top:130px; }
section.down { border-color:var(--bad); }
h2 { font-size:17px; margin:0; display:flex; justify-content:space-between; gap:8px; align-items:baseline; }
h3 { font-size:13px; color:var(--dim); margin:16px 0 2px; font-weight:600; }
.sub { color:var(--dim); font-size:12px; overflow-wrap:anywhere; }
.warn { color:var(--wait); } .bad { color:var(--bad); }
.alert { margin:8px 0; padding:8px 10px; border-left:3px solid var(--bad); background:#1b1f2a; border-radius:4px; font-size:13px; }
.meters { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:10px; margin-top:10px; }
.meter { font-size:12px; color:var(--dim); } .meter b { display:block; color:var(--text); font-size:14px; font-variant-numeric:tabular-nums; }
.bar { height:6px; background:#283044; border-radius:3px; overflow:hidden; margin-top:4px; } .bar > i { display:block; height:100%; background:var(--work); }
dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:3px 12px; margin:12px 0 0; font-size:13px; } dt { color:var(--dim); } dd { margin:0; overflow-wrap:anywhere; }
.row { padding:10px 0; border-top:1px solid var(--line); }
.row:first-of-type { border-top:0; }
.head { display:flex; gap:8px; justify-content:space-between; align-items:baseline; }
.title { font-weight:600; overflow-wrap:anywhere; min-width:0; }
.state { font-size:12px; white-space:nowrap; font-weight:600; }
.running { color:var(--work); } .waiting, .paused, .silent { color:var(--wait); } .failed, .stopped, .unknown { color:var(--bad); } .done { color:var(--ok); } .scheduled, .idle, .off { color:var(--dim); }
.count { font-variant-numeric:tabular-nums; font-size:13px; margin-top:6px; display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.pbar { height:8px; background:#283044; border-radius:4px; overflow:hidden; margin:4px 0; } .pbar > i { display:block; height:100%; background:var(--work); }
details { margin-top:10px; border-top:1px solid var(--line); } summary { cursor:pointer; color:var(--dim); min-height:44px; display:flex; align-items:center; font-size:13px; }
summary::before { content:"\25B8"; margin-right:8px; } details[open] > summary::before { content:"\25BE"; }
a:focus-visible, summary:focus-visible { outline:2px solid var(--work); outline-offset:2px; }
</style>
</head>
<body>
<header>
  <div class="top"><nav aria-label="Views"><a id="n-fleet" href="/fleet">Chats</a><a id="n-jobs" class="on" aria-current="page" href="/fleet/jobs">Jobs</a></nav><span id="ago" role="status">loading</span></div>
  <div id="sum"></div>
</header>
<main id="main"></main>
<script>
const $ = id => document.getElementById(id)
const T = new URLSearchParams(location.search).get('t')
const withT = p => T ? p + '?t=' + encodeURIComponent(T) : p
$('n-fleet').href = withT('/fleet'); $('n-jobs').href = withT('/fleet/jobs')
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';')
const dur = ms => { const s = Math.max(0, Math.round(ms / 1000)); if (s < 90) return s + ' s'; const m = Math.round(s / 60); if (m < 60) return m + ' min'; const h = Math.floor(m / 60); return h < 48 ? h + ' h ' + (m % 60) + ' min' : Math.round(h / 24) + ' days' }
const ago = t => t ? dur(Date.now() - t) + ' ago' : 'never'
const when = t => { const d = new Date(t), days = Math.abs(t - Date.now()) / 864e5, hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? hm : (days < 6 ? d.toLocaleDateString([], { weekday: 'short' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' })) + ' ' + hm }
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const n = x => Number(x).toLocaleString()
const WORD = { running: 'Running', waiting: 'Waiting', paused: 'Paused', scheduled: 'Scheduled', done: 'Finished', idle: 'Idle', off: 'Off', failed: 'Failed', stopped: 'Stopped early', silent: 'No change seen', unknown: 'Not known' }
const HOST = { ok: '', partial: 'Partly read', unreachable: 'Unreachable', stale: 'Old reading', pending: 'First read in progress', 'not-connected': 'Not connected yet' }
const ACTIVE = new Set(['running', 'waiting', 'paused', 'failed', 'stopped', 'silent', 'unknown'])
const ORDER = ['running', 'paused', 'silent', 'stopped', 'unknown', 'waiting', 'failed', 'scheduled', 'idle', 'done', 'off']
let data = null, failedAt = 0, timer = null
const open = new Set()

const isDown = h => h.state === 'unreachable' || h.state === 'stale'
// A failure, or a job that went quiet, more than a day ago is history, not something that happens now.
const old = t => (t || 0) < Date.now() - 864e5
const isActive = r => ACTIVE.has(r.state) && !(r.service && r.state === 'running') && !(r.state === 'failed' && old(r.endedAt || r.lastRunAt)) && !((r.state === 'silent' || r.state === 'stopped') && old(r.updatedAt || r.lastRunAt)) && !(r.state === 'unknown' && !['running', 'waiting', 'paused', 'silent'].includes(r.lastState))

function meter(label, pct, text) {
  return '<div class="meter">' + label + '<b>' + text + '</b><div class="bar"><i style="width:' + Math.max(0, Math.min(100, pct || 0)) + '%;background:' + (pct > 90 ? 'var(--bad)' : pct > 75 ? 'var(--wait)' : 'var(--work)') + '"></i></div></div>'
}
function bar(p) {
  const pct = p.total ? p.done / p.total * 100 : 0
  const count = p.unit === '%' ? p.done + '%' : n(p.done) + ' of ' + n(p.total) + (p.unit ? ' ' + esc(p.unit) : '') + ' (' + pct.toFixed(1) + '%)'
  return '<div class="count"><span>' + (p.label ? esc(p.label[0].toUpperCase() + p.label.slice(1)) + ': ' : '') + count + '</span><span>' + (p.etaAt ? 'ETA ' + when(p.etaAt) + ', in ' + dur(p.etaAt - Date.now()) : '') + '</span></div>' +
    '<div class="pbar" role="progressbar" aria-valuemin="0" aria-valuemax="' + p.total + '" aria-valuenow="' + p.done + '" aria-label="' + esc(p.label || 'Progress') + '"><i style="width:' + pct.toFixed(2) + '%"></i></div>'
}
function row(r) {
  const p = r.part || r.progress
  const speed = p && p.rate && p.unit !== '%' ? (p.rate * 60 >= 1 ? (p.rate * 60).toFixed(1) + ' a minute' : (p.rate * 3600).toFixed(1) + ' an hour') : ''
  const times = [
    r.startedAt && r.state !== 'done' ? 'started ' + when(r.startedAt) + ' (' + ago(r.startedAt) + ')' : '',
    r.endedAt ? 'ended ' + when(r.endedAt) : '',
    r.lastRunAt && r.state !== 'running' ? 'last run ' + when(r.lastRunAt) : '',
    r.nextRunAt ? 'next run ' + when(r.nextRunAt) : '',
    speed,
  ].filter(Boolean).join(' · ')
  return '<div class="row"><div class="head"><span class="title">' + esc(r.name) + '</span><span class="state ' + r.state + '">' + WORD[r.state] + (r.lastState ? ' (was ' + WORD[r.lastState].toLowerCase() + ')' : '') + '</span></div>' +
    (r.detail ? '<div>' + esc(r.detail) + '</div>' : '') +
    (r.progress ? bar(r.progress) : '') + (r.part ? bar(r.part) : '') +
    (times ? '<div class="sub">' + times + '</div>' : '') +
    (r.etaBasis ? '<div class="sub">' + esc(r.etaBasis) + '</div>' : '') +
    '<div class="sub">' + esc(r.kind) + (r.chat ? ' · ' + esc(r.chat) : '') + ' · read ' + clock(r.readAt) + ', ' + ago(r.readAt) + '</div></div>'
}

function hostCard(h) {
  const down = isDown(h)
  let x = '<section id="h-' + esc(h.id) + '" class="' + (down ? 'down' : '') + '"><h2><span>' + esc(h.name) + '</span><span class="state ' + (down ? 'bad' : 'warn') + '">' + HOST[h.state] + '</span></h2>'
  x += '<div class="sub">' + (h.lastReadAt ? 'Last read ' + clock(h.lastReadAt) + ', ' + ago(h.lastReadAt) + ' · read every ' + h.pollSeconds + ' s while this page is open' + (h.costMs ? ' · each read costs ' + (h.costMs / 1000).toFixed(1) + ' s of CPU time there' : '') : 'No reading yet.') + '</div>'
  if (down) x += '<div class="alert" role="alert"><b>' + (h.state === 'stale' ? 'This reading is old.' : 'This host cannot be read now.') + '</b> ' + esc(h.error || '') + ' What it is doing is not known. Rows below show what was seen last.</div>'
  else if (h.error) x += '<div class="alert">Some parts could not be read: ' + h.collectors.filter(c => c.error && !c.stub).map(c => esc(c.type) + ' (' + esc(c.error) + ')').join(' ') + '</div>'
  const m = h.machine
  if (m) {
    x += '<div class="meters">' + meter('CPU', m.cpu, m.cpu === undefined ? 'next read' : m.cpu + '%') +
      meter('RAM', m.memUsedMB / m.memTotalMB * 100, (m.memUsedMB / 1024).toFixed(1) + ' of ' + (m.memTotalMB / 1024).toFixed(0) + ' GB') +
      (m.gpu ? meter('GPU', m.gpu.util, m.gpu.util + '%' + (m.gpu.tempC ? ', ' + m.gpu.tempC + ' °C' : '')) : meter('GPU', 0, 'n/a')) +
      m.drives.map(d => meter(esc(d.name) + ' free', d.totalGB > 0 ? (1 - d.freeGB / d.totalGB) * 100 : 0, n(d.freeGB) + ' GB')).join('') + '</div>' +
      '<div class="sub" style="margin-top:6px">CPU is the average since the read before. Up since ' + (m.bootAt ? when(m.bootAt) : 'not known') + '. Read ' + clock(m.readAt) + (down ? ', before contact was lost' : '') + '.</div>'
  }
  if (h.facts.length) x += '<dl>' + h.facts.map(f => '<dt>' + esc(f.label) + '</dt><dd class="' + (f.warn ? 'warn' : '') + '">' + esc(f.value) + '</dd>').join('') + '</dl>'
  const rows = h.rows.slice().sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || !!b.progress - !!a.progress || (a.nextRunAt || Infinity) - (b.nextRunAt || Infinity) || (b.lastRunAt || b.endedAt || 0) - (a.lastRunAt || a.endedAt || 0))
  const now = rows.filter(isActive), rest = rows.filter(r => !isActive(r))
  x += '<h3>Now</h3>'
  if (now.length) x += now.map(row).join('')
  else x += '<div>' + (h.state === 'ok' ? 'No job is running or waiting.' : h.state === 'pending' ? 'Waiting for the first full read.' : down ? 'Not known: the host cannot be read.' : 'No job was seen, but not every part could be read.') + '</div>'
  if (rest.length) x += '<details data-k="' + esc(h.id) + '"' + (open.has(h.id) ? ' open' : '') + '><summary>Scheduled, finished and always-on: ' + rest.length + '</summary>' + rest.map(row).join('') + '</details>'
  return x + '</section>'
}

function render() {
  const d = data, live = d.hosts.filter(h => h.state !== 'not-connected'), later = d.hosts.filter(h => h.state === 'not-connected')
  $('sum').innerHTML = live.map(h => {
    const r = h.rows.filter(isActive), run = r.filter(x => x.state === 'running').length, bad = r.filter(x => ['failed', 'stopped', 'silent'].includes(x.state)).length, wait = r.filter(x => x.state === 'waiting' || x.state === 'paused').length
    return '<a href="#h-' + esc(h.id) + '"><b>' + esc(h.name) + '</b>' + (isDown(h) ? '<span class="bad">' + HOST[h.state].toLowerCase() + '</span>' : h.state === 'pending' ? '<span>reading</span>' : '<span>' + run + ' running' + (wait ? ', ' + wait + ' waiting' : '') + '</span>' + (bad ? '<span class="bad">' + bad + ' to check</span>' : '') + (h.state === 'partial' ? '<span class="warn">partly read</span>' : '')) + '</a>'
  }).join('')
  let x = live.map(hostCard).join('')
  if (!d.hosts.length) x += '<section class="wide"><h2>No hosts yet</h2><div>Add "hosts" to the local fleet config. docs/JOBS.md shows how.</div></section>'
  if (later.length) x += '<section class="wide"><h2>Not connected yet</h2>' + later.map(h => '<div class="row"><span class="title">' + esc(h.name) + '</span><div class="sub">' + esc(h.note || 'Turned off in the config.') + '</div></div>').join('') + '</section>'
  if (d.problems.length) x += '<section class="wide"><h2>Config problems</h2>' + d.problems.map(p => '<div class="warn">' + esc(p) + '</div>').join('') + '</section>'
  x += '<div class="sub wide">This page only reads. It has no control that changes anything on a host.</div>'
  $('main').innerHTML = x
  document.querySelectorAll('details[data-k]').forEach(e => { e.ontoggle = () => e.open ? open.add(e.dataset.k) : open.delete(e.dataset.k) })
}
function status() {
  $('ago').textContent = failedAt ? 'View offline since ' + clock(failedAt) + '. Nothing below is live.' : data ? 'Page updated ' + clock(data.at) : 'loading'
  $('ago').className = failedAt ? 'bad' : ''
  $('main').style.opacity = failedAt ? .5 : 1
}
async function load() {
  clearTimeout(timer)
  let pending = false
  try {
    const r = await fetch(withT('/fleet/jobs.json'), { cache: 'no-store' })
    if (!r.ok) throw new Error(r.status)
    data = await r.json(); failedAt = 0; render()
    pending = data.hosts.some(h => h.state === 'pending')
  } catch (e) { failedAt = failedAt || Date.now() }
  status()
  if (!document.hidden) timer = setTimeout(load, pending ? 2000 : 10000)
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); else clearTimeout(timer) })
load()
</script>
</body>
</html>`
