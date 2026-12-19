/** The fleet page: one self-contained HTML document, phone-first, no build step. */
export const FLEET_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Agent Flow: fleet</title>
<link rel="icon" type="image/png" href="/fleet/icon-192.png">
<link rel="apple-touch-icon" href="/fleet/icon-192.png">
<meta name="apple-mobile-web-app-title" content="Fleet">
<style>
:root { --bg:#0b0d12; --card:#141821; --line:#232938; --text:#e6e9ef; --dim:#8b93a7; --ok:#3ecf8e; --work:#4ea1ff; --job:#b58cff; --wait:#ffb547; --bad:#ff5d5d; }
* { box-sizing: border-box; }
html, body { overflow-x:hidden; }
body { margin:0; background:var(--bg); color:var(--text); font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; padding:env(safe-area-inset-top) 0 40px; }
header { position:sticky; top:0; z-index:2; background:rgba(11,13,18,.94); backdrop-filter:blur(8px); border-bottom:1px solid var(--line); padding:10px 14px; }
h1 { font-size:16px; margin:0 0 8px; display:flex; gap:8px; align-items:center; justify-content:space-between; }
h2 { font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:var(--dim); margin:0 0 8px; display:flex; justify-content:space-between; gap:8px; }
main { padding:12px; display:grid; gap:12px; grid-template-columns:1fr; max-width:1400px; margin:0 auto; }
@media (min-width:900px) { main { grid-template-columns:1fr 1fr; } .wide { grid-column:1 / -1; } }
section.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px; min-width:0; }
.meters { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
.meter { font-size:12px; color:var(--dim); }
.meter b { color:var(--text); font-size:15px; }
.bar { height:6px; background:#1f2533; border-radius:3px; overflow:hidden; margin-top:4px; }
.bar > i { display:block; height:100%; background:var(--work); }
.row { display:grid; grid-template-columns:12px 1fr auto; gap:8px; padding:8px 0; border-top:1px solid var(--line); align-items:start; }
.row:first-child { border-top:0; }
.dot { width:10px; height:10px; border-radius:50%; margin-top:4px; }
.s-waiting { background:var(--wait); } .s-working { background:var(--work); } .s-job { background:var(--job); } .s-idle { background:#4a5266; } .s-closed { background:transparent; border:1px solid #4a5266; }
.title { font-weight:600; word-break:break-word; }
.sub { color:var(--dim); font-size:12px; word-break:break-word; }
.num { text-align:right; font-variant-numeric:tabular-nums; font-size:12px; color:var(--dim); white-space:nowrap; }
.num b { color:var(--text); }
.child { margin-left:18px; }
.tag { display:inline-block; font-size:11px; padding:0 6px; border-radius:8px; border:1px solid var(--line); color:var(--dim); margin-left:4px; }
.tag.orch { color:var(--ok); border-color:#245c45; }
.tag.warn { color:var(--wait); border-color:#5c4724; }
.tag.bad { color:var(--bad); border-color:#5c2424; }
.q { cursor:pointer; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
.q.open { display:block; }
.q { margin-top:4px; padding:6px 8px; background:#1b1f2a; border-left:3px solid var(--wait); border-radius:4px; font-size:13px; }
.slots { display:flex; gap:6px; margin:4px 0 10px; }
.slot { flex:1; height:10px; border-radius:3px; background:#1f2533; }
.slot.on { background:var(--job); } .slot.over { background:var(--bad); }
button, select { background:#1b2030; color:var(--text); border:1px solid var(--line); border-radius:8px; padding:6px 10px; font:inherit; }
button.on { border-color:var(--work); color:var(--work); }
a { color:var(--work); }
.controls { display:flex; gap:6px; flex-wrap:wrap; align-items:center; font-size:12px; color:var(--dim); }
code { word-break:break-all; white-space:pre-wrap; background:#1b1f2a; padding:1px 4px; border-radius:4px; font-size:12px; }
nav { display:flex; gap:4px; } nav a { color:var(--dim); text-decoration:none; padding:0 10px; min-height:44px; display:flex; align-items:center; border-bottom:2px solid transparent; font-size:14px; } nav a.on { color:var(--text); border-color:var(--work); }
.empty { color:var(--dim); font-size:13px; padding:4px 0; }
details summary { cursor:pointer; color:var(--dim); font-size:12px; }
.pbar { height:8px; background:#1f2533; border-radius:4px; overflow:hidden; margin:4px 0; }
.pbar > i { display:block; height:100%; background:var(--ok); }
</style>
</head>
<body>
<header>
  <h1><nav aria-label="Views"><a class="on" aria-current="page" href="#">Chats</a><a id="n-jobs" href="/fleet/jobs">Jobs</a></nav><span class="controls">
    <span id="ago">loading</span>
    <button id="m-eff" title="Sample every 10 s; the page refreshes every 10 s">Efficient</button>
    <button id="m-live" title="Sample every 3 s; the page refreshes every 3 s; costs more CPU">Live</button>
  </span></h1>
  <div class="meters" id="meters"></div>
</header>
<main>
  <section class="card" id="needs"></section>
  <section class="card" id="heavy"></section>
  <section class="card wide" id="progress"></section>
  <section class="card wide" id="chats"></section>
  <section class="card wide" id="top"></section>
  <section class="card wide" id="about"></section>
</main>
<script>
const $ = id => document.getElementById(id)
const T = new URLSearchParams(location.search).get('t')
const withT = p => T ? p + (p.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(T) : p
$('n-jobs').href = withT('/fleet/jobs')
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]))
const short = id => id ? id.replace('local_', '').slice(0, 8) : ''
const dur = ms => { if (!(ms > 0)) return ''; const m = Math.round(ms / 60000); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min' }
const ago = t => t ? dur(Date.now() - t) + ' ago' : ''
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
let showQuiet = localStorage.getItem('fleet.quiet') === '1'
let data = null, timer = null
const openQs = new Set()

function meter(label, pct, text) {
  pct = Math.max(0, Math.min(100, pct || 0))
  const color = pct > 85 ? 'var(--bad)' : pct > 60 ? 'var(--wait)' : 'var(--work)'
  return '<div class="meter">' + label + ' <b>' + text + '</b><div class="bar"><i style="width:' + pct + '%;background:' + color + '"></i></div></div>'
}

function render() {
  const d = data
  const m = d.machine
  $('ago').textContent = m ? 'sample ' + Math.round((Date.now() - m.at) / 1000) + ' s ago' : 'no sample yet'
  $('m-eff').className = d.mode === 'efficient' ? 'on' : ''
  $('m-live').className = d.mode === 'live' ? 'on' : ''
  $('meters').innerHTML = m
    ? meter('CPU', m.cpuTotal, m.cpuTotal + '%') + meter('RAM', m.memUsedMB / m.memTotalMB * 100, (m.memUsedMB / 1024).toFixed(1) + ' / ' + (m.memTotalMB / 1024).toFixed(0) + ' GB') +
      meter('GPU', m.gpuUtil, m.gpuUtil != null ? m.gpuUtil + '%' + (m.gpuMemUsedMB ? ' · ' + (m.gpuMemUsedMB / 1024).toFixed(1) + ' GB' : '') : 'n/a')
    : '<div class="empty">Waiting for the first sample.</div>'

  const title = new Map(d.chats.map(c => [c.id, c.title]))
  // Needs you
  const waiting = d.chats.filter(c => c.state === 'waiting')
  let h = '<h2><span>Needs you</span><span>' + (waiting.length + d.decisions.open.length) + '</span></h2>'
  if (!waiting.length && !d.decisions.open.length) h += '<div class="empty">Nothing waits on you.</div>'
  for (const c of waiting) {
    h += '<div class="row"><div class="dot s-waiting"></div><div><div class="title">' + esc(c.title) + '</div><div class="sub">' + esc(c.section || 'no section') + ' · ' + esc(c.detail) + ' · ' + ago(c.lastActivityAt) + '</div>' +
      (c.ownerQuestion ? '<div class="q' + (openQs.has(c.id) ? ' open' : '') + '" data-k="' + esc(c.id) + '">' + esc(c.ownerQuestion) + '</div>' : '') + '</div><div class="num">' + short(c.id) + '</div></div>'
  }
  if (d.decisions.open.length) {
    h += '<details' + (waiting.length ? '' : ' open') + '><summary>' + d.decisions.open.length + ' open decision cards' + (d.decisions.url ? ' · <a href="' + esc(d.decisions.url) + '" target="_blank" rel="noopener">open the Decisions page</a>' : '') + '</summary>'
    for (const c of d.decisions.open.slice(0, 40)) h += '<div class="sub">' + esc(c.title) + (c.ownerChat && title.get(c.ownerChat) ? ' <span class="tag">' + esc(title.get(c.ownerChat)) + '</span>' : '') + '</div>'
    h += '</details>'
  }
  const boardQs = d.sections.filter(s => s.boardDecisions)
  if (boardQs.length) h += '<div class="sub" style="margin-top:8px">Open items on orchestrator boards: ' + boardQs.map(s => esc(s.name) + ' ' + s.boardDecisions).join(', ') + '</div>'
  $('needs').innerHTML = h

  // Heavy jobs
  const run = d.heavy.running, lim = d.heavy.limit
  h = '<h2><span>Heavy jobs</span><span>' + run.length + ' / ' + lim + ' running</span></h2>' +
    (d.heavy.hold ? '<div class="q" style="border-color:var(--wait)"><b>Queue on hold</b>' + (d.heavy.hold.at ? ' since ' + clock(Date.parse(d.heavy.hold.at)) : '') + ': ' + esc(d.heavy.hold.reason || '') + '. Running jobs go on; no waiting job starts until it is resumed.</div>' : '') +
    '<div class="slots">'
  for (let i = 0; i < Math.max(lim, run.length); i++) h += '<div class="slot' + (i < run.length ? (i >= lim ? ' over' : ' on') : '') + '"></div>'
  h += '</div>'
  if (run.length > lim) h += '<div class="q" style="border-color:var(--bad)">Over the limit of ' + lim + ' heavy jobs at once.</div>'
  if (!run.length) h += '<div class="empty">No heavy job is running.</div>'
  for (const j of run) {
    h += '<div class="row"><div class="dot s-job"></div><div><div class="title">' + esc(j.kind) + (j.queued ? ' <span class="tag">queued</span>' : ' <span class="tag warn">not queued</span>') + '</div><div class="sub">' +
      esc(j.chatTitle || 'chat not found') + (j.chatVia === 'command' ? ' <span class="tag" title="The chat CLI that started it has exited; matched by the command in the chat transcript">matched by command</span>' : '') + (j.startedAt ? ' · running ' + dur(Date.now() - j.startedAt) : '') + '</div><div class="sub"><code>' + esc(j.cmd.slice(0, 140)) + '</code></div></div>' +
      '<div class="num"><b>' + j.cpu + '%</b> CPU<br>' + (j.gpu ? '<b>' + j.gpu + '%</b> GPU<br>' : '') + (j.memMB / 1024).toFixed(1) + ' GB</div></div>'
  }
  if (d.heavy.waiting.length) {
    h += '<h2 style="margin-top:10px"><span>Waiting for a slot</span><span>' + d.heavy.waiting.length + '</span></h2>'
    d.heavy.waiting.forEach((t, i) => { h += '<div class="sub">' + (i + 1) + '. ' + esc(t.kind) + ' · ' + esc(t.chat) + ' · ' + ago(t.queuedAt) + '</div>' })
  }
  if (d.heavy.lanes.length) h += '<div class="sub" style="margin-top:8px">Test lanes held: ' + d.heavy.lanes.map(l => 'lane ' + l.lane + ' (' + esc(l.chat) + ')').join(', ') + '</div>'
  $('heavy').innerHTML = h

  // Progress
  h = '<h2><span>Progress and ETA</span><span>' + d.progress.length + '</span></h2>'
  if (!d.progress.length) h += '<div class="empty">No job reports progress. Long jobs report through <code>tools/progress-report.mjs</code> or a log listed in the fleet config.</div>'
  for (const p of d.progress) {
    const pct = p.total ? p.done / p.total * 100 : 0
    h += '<div style="padding:6px 0"><div class="title">' + esc(p.name) + (p.chat && title.get(p.chat) ? ' <span class="tag">' + esc(title.get(p.chat)) + '</span>' : '') + '</div>' +
      '<div class="pbar"><i style="width:' + pct.toFixed(1) + '%"></i></div><div class="sub">' + p.done.toLocaleString() + ' of ' + p.total.toLocaleString() + (p.unit ? ' ' + esc(p.unit) : '') + ' · ' + pct.toFixed(1) + '%' +
      (p.etaAt ? ' · ETA ' + clock(p.etaAt) + ' (' + dur(p.etaAt - Date.now()) + ')' : ' · ETA --') + ' · updated ' + ago(p.updatedAt) + (p.item ? '<br>' + esc(p.item) : '') + '</div></div>'
  }
  $('progress').innerHTML = h

  // Chats by section
  const counts = { waiting: 0, working: 0, job: 0, idle: 0, closed: 0 }
  for (const c of d.chats) counts[c.state]++
  h = '<h2><span>Chats</span><span>' + counts.working + ' working · ' + counts.job + ' on a job · ' + counts.waiting + ' waiting · ' + counts.idle + ' idle</span></h2>' +
    '<div class="controls" style="margin-bottom:6px"><label><input type="checkbox" id="quiet"' + (showQuiet ? ' checked' : '') + '> show idle and closed chats</label></div>'
  const bySec = new Map()
  for (const c of d.chats) { const k = c.sectionId || ''; if (!bySec.has(k)) bySec.set(k, []); bySec.get(k).push(c) }
  const secs = [...d.sections.filter(s => bySec.has(s.id)), ...(bySec.has('') ? [{ id: '', name: 'No section' }] : [])]
  const rank = { waiting: 0, working: 1, job: 2, idle: 3, closed: 4 }
  const ids = new Set(d.chats.map(c => c.id))
  for (const s of secs) {
    const list = bySec.get(s.id)
    const active = list.filter(c => c.state !== 'idle' && c.state !== 'closed')
    const shown = showQuiet ? list : list.filter(c => c.state !== 'idle' && c.state !== 'closed' || c.isOrchestrator)
    if (!shown.length) continue
    h += '<details open><summary><b style="color:var(--text)">' + esc(s.name) + '</b> · ' + active.length + ' active of ' + list.length + '</summary>'
    // Orchestrator first, then each chat with its children under it.
    const roots = shown.filter(c => !c.parentId || !ids.has(c.parentId) || !shown.some(x => x.id === c.parentId))
    roots.sort((a, b) => (b.isOrchestrator - a.isOrchestrator) || (rank[a.state] - rank[b.state]) || ((b.lastActivityAt || 0) - (a.lastActivityAt || 0)))
    const draw = (c, depth) => {
      h += '<div class="row' + (depth ? ' child' : '') + '"><div class="dot s-' + c.state + '"></div><div><div class="title">' + esc(c.title) +
        (c.isOrchestrator ? '<span class="tag orch">orchestrator</span>' : '') + '</div><div class="sub">' + esc(c.detail) +
        (c.turnStartedAt ? ' · turn ' + dur(Date.now() - c.turnStartedAt) : '') + (c.lastActivityAt ? ' · active ' + ago(c.lastActivityAt) : '') +
        (c.model ? ' · ' + esc(c.model.replace('claude-', '')) + (c.effort ? ' ' + esc(c.effort) : '') : '') + '</div>'
      for (const j of c.jobs) h += '<div class="sub"><code>' + esc((j.name + ': ' + j.cmd).slice(0, 120)) + '</code> ' + j.cpu + '% CPU' + (j.gpu ? ' ' + j.gpu + '% GPU' : '') + (j.startedAt ? ' · ' + dur(Date.now() - j.startedAt) : '') + '</div>'
      for (const p of c.progress) h += '<div class="sub">' + esc(p.name) + ': ' + (p.total ? (p.done / p.total * 100).toFixed(1) : 0) + '%' + (p.etaAt ? ', ETA ' + clock(p.etaAt) : '') + '</div>'
      h += '</div><div class="num">' + (c.cpu ? '<b>' + c.cpu + '%</b> CPU<br>' : '') + (c.gpu ? '<b>' + c.gpu + '%</b> GPU<br>' : '') + (c.memMB ? (c.memMB / 1024).toFixed(1) + ' GB<br>' : '') + short(c.id) + '</div></div>'
      const kids = shown.filter(x => x.parentId === c.id).sort((a, b) => rank[a.state] - rank[b.state])
      for (const k of kids) draw(k, depth + 1)
    }
    for (const r of roots) draw(r, 0)
    h += '</details>'
  }
  $('chats').innerHTML = h
  $('quiet').onchange = e => { showQuiet = e.target.checked; localStorage.setItem('fleet.quiet', showQuiet ? '1' : '0'); render() }

  // Top processes
  h = '<h2><span>What uses the PC</span><span>' + (m ? m.procCount + ' processes' : '') + '</span></h2>'
  for (const p of d.top) {
    h += '<div class="row"><div></div><div><div class="title">' + esc(p.name) + (p.chatTitle ? ' <span class="tag">' + esc(p.chatTitle) + '</span>' : '') + '</div><div class="sub"><code>' + esc((p.cmd || '').slice(0, 120)) + '</code></div></div>' +
      '<div class="num"><b>' + p.cpu + '%</b> CPU' + (p.gpu ? '<br><b>' + p.gpu + '%</b> GPU' : '') + '<br>' + (p.memMB / 1024).toFixed(1) + ' GB<br>pid ' + p.pid + '</div></div>'
  }
  if (m && m.gpuProcAt) h += '<div class="sub">GPU per process read ' + ago(m.gpuProcAt) + '; the total at the top is live.</div>'
  $('top').innerHTML = h

  $('about').innerHTML = '<h2><span>About this view</span></h2><div class="sub">Read-only: it never starts, stops or messages a chat. ' +
    'Efficient mode samples every 10 s, Live every 3 s. Sampling itself costs about ' + (m ? m.sampleMs : '?') + ' ms per sample. ' +
    (d.notes.length ? '<br>' + d.notes.map(esc).join('<br>') : '') + '</div>'
}

async function load() {
  try {
    const r = await fetch(withT('/fleet.json'), { cache: 'no-store' })
    data = await r.json()
    render()
  } catch (e) { $('ago').textContent = 'offline' }
  clearTimeout(timer)
  timer = setTimeout(load, data && data.mode === 'live' ? 3000 : 10000)
}
async function setMode(mode) {
  await fetch(withT('/fleet/mode'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) })
  load()
}
$('m-eff').onclick = () => setMode('efficient')
$('m-live').onclick = () => setMode('live')
document.addEventListener('click', e => { const q = e.target.closest && e.target.closest('.q'); if (q) { q.classList.toggle('open'); const k = q.dataset.k; if (k) q.classList.contains('open') ? openQs.add(k) : openQs.delete(k) } })
document.addEventListener('visibilitychange', () => { if (!document.hidden) load() })
load()
</script>
</body>
</html>`
