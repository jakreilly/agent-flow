/**
 * Process, CPU, RAM and GPU sampler for Windows.
 *
 * One long-lived PowerShell process samples every `intervalS` seconds and
 * prints one JSON line per sample. Starting PowerShell once instead of per
 * sample keeps the sampler itself cheap (it shows up in its own list, so its
 * cost is visible). It only reads WMI performance classes and nvidia-smi.
 */
import { spawn, ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as readline from 'readline'

export interface ProcSample {
  pid: number
  ppid: number
  name: string
  /** Share of the whole machine's CPU, percent (0-100). */
  cpu: number
  /** Private working set, MB. */
  memMB: number
  /** GPU engine utilisation attributed to this process, percent. */
  gpu: number
  /** Command line, cut to 300 characters. */
  cmd: string
  /** --resume / --session-id value when this is a Claude Code CLI process. */
  cliSession?: string
  /** True for the Claude Code CLI (one per chat). */
  isCli: boolean
  /** True for a shell started by the Bash tool (a command a chat is running). */
  isToolShell: boolean
  startedAt?: number
}

export interface MachineSample {
  at: number
  cores: number
  cpuTotal: number
  memUsedMB: number
  memTotalMB: number
  gpuName?: string
  gpuUtil?: number
  gpuMemUsedMB?: number
  gpuMemTotalMB?: number
  /** When the per-process GPU figures were read (they lag the rest). */
  gpuProcAt?: number
  procs: ProcSample[]
  /** How long the sample took, ms. */
  sampleMs: number
}

const SCRIPT = String.raw`
param([int]$Interval = 10)
$ErrorActionPreference = 'SilentlyContinue'
$cores = [Environment]::ProcessorCount
$nvsmi = (Get-Command nvidia-smi -ErrorAction SilentlyContinue).Source
$meta = @{}      # "pid:startTicks" -> ppid, name, cmd, session id, flags (command lines never change)
$prevCpu = @{}   # same key -> TotalProcessorTime ticks at the last sample
$prevAt = $null
$tick = 0
function Add-Meta($rows) {
  foreach ($w in $rows) {
    $cmd = [string]$w.CommandLine
    $sid = $null
    if ($cmd -match '--(?:resume|session-id)[= ]"?([0-9a-fA-F-]{36})') { $sid = $Matches[1] }
    $k = '' + $w.ProcessId + ':' + $(if ($w.CreationDate) { $w.CreationDate.ToUniversalTime().Ticks } else { 0 })
    $script:metaByPid[[int]$w.ProcessId] = [pscustomobject]@{
      ppid = [int]$w.ParentProcessId
      cmd = if ($cmd.Length -gt 300) { $cmd.Substring(0, 300) } else { $cmd }
      sid = $sid
      isCli = ([string]$w.ExecutablePath) -match '\\claude-code\\'
      isToolShell = $cmd -match 'shell-snapshots'
    }
  }
}
$metaByPid = @{}
$gpu = @{}
$gpuAt = $null
$prevRaw = $null
while ($true) {
  $t0 = Get-Date
  $tick++
  $now = [DateTime]::UtcNow
  $plist = Get-Process
  # Command lines and parents come from WMI, which is slow with ~1500 processes:
  # a full pass once a minute, and in between only for processes not seen yet.
  $missing = @($plist | Where-Object { -not $metaByPid.ContainsKey($_.Id) } | ForEach-Object { $_.Id })
  if ($tick -eq 1 -or ($tick % [Math]::Max(1, [int](60 / $Interval))) -eq 0 -or $missing.Count -gt 150) {
    $metaByPid = @{}
    Add-Meta (Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine,ExecutablePath,CreationDate)
  } elseif ($missing.Count -gt 0) {
    $filter = ($missing | ForEach-Object { "ProcessId=$_" }) -join ' OR '
    Add-Meta (Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ParentProcessId,CommandLine,ExecutablePath,CreationDate)
  }
  # Per-process GPU comes from the GPU Engine counters, which take seconds to read,
  # so they are read once a minute (every 20 s in live mode) and reused in between.
  $gpuEvery = if ($Interval -le 5) { [Math]::Max(1, [int](20 / $Interval)) } else { [Math]::Max(1, [int](60 / $Interval)) }
  if ($tick -eq 1 -or ($tick % $gpuEvery) -eq 0) {
    $gpu = @{}
    foreach ($s in (Get-Counter '\GPU Engine(*)\Utilization Percentage' -ErrorAction SilentlyContinue).CounterSamples) {
      if ($s.CookedValue -gt 0.1 -and $s.InstanceName -match '^pid_(\d+)_') {
        $k = [int]$Matches[1]; $gpu[$k] = [Math]::Min(100, [Math]::Round($gpu[$k] + $s.CookedValue, 1))
      }
    }
    $gpuAt = [int64]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
  }
  $elapsed = if ($prevAt) { ($now - $prevAt).TotalMilliseconds } else { 0 }
  $nextCpu = @{}
  $sumCpu = 0.0
  $procs = foreach ($p in $plist) {
    $id = $p.Id; $cpuMs = $null; $st = $null
    try { $cpuMs = $p.TotalProcessorTime.TotalMilliseconds; $st = $p.StartTime.ToUniversalTime() } catch {}
    $k = '' + $id + ':' + $(if ($st) { $st.Ticks } else { 0 })
    $pct = 0
    if ($cpuMs -ne $null) {
      $nextCpu[$k] = $cpuMs
      if ($elapsed -gt 0 -and $prevCpu.ContainsKey($k)) { $pct = [Math]::Max(0, ($cpuMs - $prevCpu[$k]) / $elapsed * 100 / $cores) }
    }
    $sumCpu += $pct
    $m = $metaByPid[$id]
    [pscustomobject]@{
      pid = $id; ppid = if ($m) { $m.ppid } else { 0 }; name = $p.ProcessName
      cpu = [Math]::Round($pct, 1); memMB = [Math]::Round($p.PrivateMemorySize64 / 1MB)
      gpu = if ($gpu.ContainsKey($id)) { $gpu[$id] } else { 0 }
      cmd = if ($m) { $m.cmd } else { '' }; cliSession = if ($m) { $m.sid } else { $null }
      isCli = [bool]($m -and $m.isCli); isToolShell = [bool]($m -and $m.isToolShell)
      startedAt = if ($st) { [int64](($st - [datetime]'1970-01-01').TotalMilliseconds) } else { $null }
    }
  }
  $prevCpu = $nextCpu; $prevAt = $now
  # The machine total from the _Total counter: per-process sums miss protected processes (Defender, System).
  # Raw counter, differenced here: PercentProcessorTime counts idle 100 ns ticks (an inverse timer).
  $raw = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'" -Property PercentProcessorTime,Timestamp_Sys100NS
  $cpuAll = $null
  if ($raw -and $prevRaw) {
    $dt = [double]$raw.Timestamp_Sys100NS - [double]$prevRaw.Timestamp_Sys100NS
    if ($dt -gt 0) { $cpuAll = [Math]::Max(0, 100 * (1 - ([double]$raw.PercentProcessorTime - [double]$prevRaw.PercentProcessorTime) / $dt)) }
  }
  $prevRaw = $raw
  $os = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize,FreePhysicalMemory
  $out = [ordered]@{
    at = [int64]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()); cores = $cores
    cpuTotal = [Math]::Min(100, [Math]::Round($(if ($cpuAll -ne $null) { $cpuAll } else { $sumCpu }), 1))
    memUsedMB = [Math]::Round(($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) / 1KB)
    memTotalMB = [Math]::Round($os.TotalVisibleMemorySize / 1KB)
    procs = @($procs)
    gpuProcAt = $gpuAt
  }
  if ($nvsmi) {
    $l = & $nvsmi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits | Select-Object -First 1
    if ($l) { $f = $l -split ',\s*'; $out.gpuName = $f[0]; $out.gpuUtil = [double]$f[1]; $out.gpuMemUsedMB = [double]$f[2]; $out.gpuMemTotalMB = [double]$f[3] }
  }
  $out.sampleMs = [int]((Get-Date) - $t0).TotalMilliseconds
  if ($elapsed -gt 0) {
    [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 4))
    [Console]::Out.Flush()
  }
  $sleep = [Math]::Max(1, $Interval - ((Get-Date) - $t0).TotalSeconds)
  Start-Sleep -Milliseconds ([int]($sleep * 1000))
}
`

export class Sampler {
  private child?: ChildProcess
  private latest?: MachineSample
  private intervalS: number
  private stopped = false

  constructor(intervalS: number) { this.intervalS = intervalS }

  get sample(): MachineSample | undefined { return this.latest }

  start() {
    if (process.platform !== 'win32') {
      console.error('Fleet: the process sampler is Windows-only for now; CPU, RAM and GPU columns stay empty.')
      return
    }
    const dir = path.join(os.homedir(), '.agent-flow')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'fleet-sampler.ps1')
    fs.writeFileSync(file, SCRIPT)
    this.child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-Interval', String(this.intervalS)], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    readline.createInterface({ input: this.child.stdout! }).on('line', line => {
      try { this.latest = JSON.parse(line) } catch { /* partial line */ }
    })
    this.child.stderr!.on('data', () => { /* WMI noise; ignored */ })
    this.child.on('exit', code => {
      this.child = undefined
      if (!this.stopped) {
        console.error(`Fleet: sampler exited (${code}); restarting in 10 s.`)
        setTimeout(() => this.start(), 10_000)
      }
    })
  }

  setInterval(intervalS: number) {
    if (intervalS === this.intervalS) return
    this.intervalS = intervalS
    if (this.child) { this.child.removeAllListeners('exit'); this.child.kill(); this.child = undefined; this.start() }
  }

  stop() {
    this.stopped = true
    this.child?.kill()
  }
}
