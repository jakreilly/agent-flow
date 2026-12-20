/**
 * One read-only PowerShell script per poll, sent on stdin, so nothing is written to the host.
 * It gets a list of asks (base64 JSON, so no option can become code) and prints one JSON line.
 * Each ask reports its own error: a failed read must never look like an empty one.
 */
import { spawn } from 'child_process'
import { buildShScript, parseShReply } from './linux'
import type { Reach } from './types'

/** tasks and processes are Windows only; ps, docker, vms and mdstat are Linux only. */
export interface Ask { key: string; kind: 'tasks' | 'files' | 'processes' | 'machine' | 'ps' | 'docker' | 'vms' | 'mdstat'; [option: string]: unknown }

export interface PsReply {
  at: number
  offsetMin: number
  tookMs: number
  /** CPU time the read used on the host, from start to end. */
  cpuMs?: number
  r: Record<string, { data?: any; error?: string }>
}

const MARK = '@@FLEET@@'
const BOOT = '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'

export const SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'
$sw = [Diagnostics.Stopwatch]::StartNew()
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
$asks = @((ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__ASKS__')))).asks)
function Ms($d) { if ($d -and $d.Year -gt 2000) { [int64]($d.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds } else { $null } }
function Full($p) { if ($p -like '~*') { $env:USERPROFILE + $p.Substring(1) } else { $p } }
function Tail($p, $max) {
  $fs = New-Object IO.FileStream($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  try {
    $cut = $fs.Length -gt $max
    if ($cut) { [void]$fs.Seek(-$max, [IO.SeekOrigin]::End) }
    $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8, $true)
    @{ text = $sr.ReadToEnd(); cut = $cut }
  } finally { $fs.Dispose() }
}
# The Task Scheduler COM object: about a quarter of the time of Get-ScheduledTask, with no module to load.
$states = @('Unknown', 'Disabled', 'Queued', 'Ready', 'Running')
$root = $null
function Tasks { if (-not $script:root) { $v = New-Object -ComObject Schedule.Service; $v.Connect(); $script:root = $v.GetFolder('\') }; $script:root }
function TaskState($name) {
  try { $t = (Tasks).GetTask('\' + $name); @{ found = $true; state = $states[[int]$t.State]; lastRun = Ms $t.LastRunTime } }
  catch { if ($_.Exception.HResult -eq -2147024894 -or $_.Exception.InnerException.HResult -eq -2147024894) { @{ found = $false } } else { @{ error = $_.Exception.Message } } }
}
$r = @{}
foreach ($a in $asks) {
  try {
    $d = $null
    if ($a.kind -eq 'tasks') {
      $d = @((Tasks).GetTasks(1) | Where-Object { (-not $a.include -or $_.Name -match $a.include) -and (-not $a.exclude -or $_.Name -notmatch $a.exclude) } | ForEach-Object {
        $n = $null; try { $n = $_.Definition.Triggers.Count } catch {}
        @{ name = $_.Name; state = $states[[int]$_.State]; lastRun = Ms $_.LastRunTime; lastResult = $_.LastTaskResult; nextRun = Ms $_.NextRunTime; triggers = $n }
      })
    } elseif ($a.kind -eq 'files') {
      $d = @{}
      if ($a.dir) {
        $dir = Full $a.dir
        $d.found = Test-Path -LiteralPath $dir
        $d.files = @(if ($d.found) {
          Get-ChildItem -LiteralPath $dir -Filter *.json -File | Where-Object { $_.LastWriteTime -gt (Get-Date).AddDays(-7) } | Sort-Object LastWriteTime -Descending | Select-Object -First 50 | ForEach-Object {
            $x = $null; try { $x = Tail $_.FullName 16384 } catch {}
            if ($x) {
              $alive = $null
              if ($x.text -match '"pid"\s*:\s*(\d+)') {
                $p = Get-Process -Id ([int]$Matches[1]) -ErrorAction SilentlyContinue
                # A process that started after the last write is another program with a reused pid.
                $alive = [bool]$p; if ($p) { try { if ($p.StartTime -gt $_.LastWriteTime.AddSeconds(5)) { $alive = $false } } catch {} }
              }
              @{ name = $_.Name; text = $x.text; mtime = Ms $_.LastWriteTime; pidAlive = $alive }
            }
          }
        })
      } else {
        $f = Full $a.path
        $d.found = Test-Path -LiteralPath $f
        if ($d.found) { $x = Tail $f 262144; $d.text = $x.text; $d.cut = $x.cut; $d.mtime = Ms (Get-Item -LiteralPath $f).LastWriteTime }
        if ($a.task) { $d.task = TaskState $a.task }
        if ($a.taskMatch) { $d.tasks = @((Tasks).GetTasks(1) | Where-Object { $_.Name -match $a.taskMatch } | ForEach-Object { @{ name = $_.Name; state = $states[[int]$_.State]; lastRun = Ms $_.LastRunTime; nextRun = Ms $_.NextRunTime } }) }
        if ($a.detail) {
          $n = Get-ChildItem -Path (Full $a.detail) -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
          if ($n) { $x = Tail $n.FullName 8192; $d.detail = @{ name = $n.Name; text = $x.text } }
        }
      }
    } elseif ($a.kind -eq 'processes') {
      $all = Get-Process
      $d = @(foreach ($n in $a.names) {
        $m = @($all | Where-Object { $_.ProcessName -eq $n }); $s = $null
        foreach ($p in $m) { try { if (-not $s -or $p.StartTime -lt $s) { $s = $p.StartTime } } catch {} }
        @{ name = $n; count = $m.Count; startedAt = Ms $s }
      })
    } elseif ($a.kind -eq 'machine') {
      $os = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize, FreePhysicalMemory, LastBootUpTime
      $c = Get-CimInstance Win32_PerfRawData_PerfOS_Processor -Filter "Name='_Total'" -Property PercentProcessorTime, Timestamp_Sys100NS
      $d = @{
        idle100ns = [string]$c.PercentProcessorTime; stamp100ns = [string]$c.Timestamp_Sys100NS
        memTotalKB = [int64]$os.TotalVisibleMemorySize; memFreeKB = [int64]$os.FreePhysicalMemory; bootAt = Ms $os.LastBootUpTime
        drives = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -Property DeviceID, VolumeName, FreeSpace, Size | ForEach-Object { @{ name = $_.DeviceID; label = $_.VolumeName; free = [int64]$_.FreeSpace; size = [int64]$_.Size } })
      }
      $nv = Get-Command nvidia-smi -ErrorAction SilentlyContinue
      if ($nv) { try { $d.gpu = [string](& $nv.Source --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits | Select-Object -First 1) } catch {} }
    } else { throw "This host has no $($a.kind) reading: it is a Linux reading." }
    $r[$a.key] = @{ data = $d }
  } catch { $r[$a.key] = @{ error = [string]$_.Exception.Message } }
}
$o = @{ at = Ms (Get-Date); offsetMin = [TimeZoneInfo]::Local.GetUtcOffset([datetime]::Now).TotalMinutes; tookMs = [int]$sw.ElapsedMilliseconds; cpuMs = [int](Get-Process -Id $PID).TotalProcessorTime.TotalMilliseconds; r = $r }
[Console]::Out.WriteLine('@@FLEET@@' + ($o | ConvertTo-Json -Compress -Depth 8))
`

export function buildScript(asks: Ask[]): string {
  return SCRIPT.replace('__ASKS__', Buffer.from(JSON.stringify({ asks }), 'utf8').toString('base64'))
}

export function parseReply(stdout: string): PsReply | undefined {
  const line = stdout.split(/\r?\n/).find(l => l.includes(MARK))
  if (!line) return undefined
  try { return JSON.parse(line.slice(line.indexOf(MARK) + MARK.length)) } catch { return undefined }
}

export const isLinux = (reach: Reach) => reach.type === 'ssh' && reach.os === 'linux'

export function command(reach: Reach): { file: string; args: string[] } {
  if (reach.type === 'local') return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', BOOT] }
  if (reach.type !== 'ssh') throw new Error('This host has no shell; use collectors that talk to a service.')
  // A target that starts with "-" would be read as an ssh option.
  if (!reach.target || /^-|\s/.test(reach.target)) throw new Error('The ssh target is not valid.')
  const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2']
  if (reach.keyFile) args.push('-i', reach.keyFile, '-o', 'IdentitiesOnly=yes')
  if (reach.port) args.push('-p', String(reach.port))
  return { file: 'ssh', args: [...args, reach.target, isLinux(reach) ? 'sh -s' : BOOT] }
}

/** Short reason for a failed ssh call, without the address. */
export function sshReason(stderr: string): string {
  if (/timed out/i.test(stderr)) return 'The host does not answer (connection timed out).'
  if (/refused/i.test(stderr)) return 'The host refuses SSH connections.'
  if (/no route|unreachable/i.test(stderr)) return 'There is no network route to the host.'
  if (/could not resolve/i.test(stderr)) return 'The host name does not resolve.'
  if (/permission denied/i.test(stderr)) return 'SSH login was refused (key or user).'
  if (/host key verification/i.test(stderr)) return 'The SSH host key is unknown or has changed.'
  return 'The read ended without an answer.'
}

export function runAsks(reach: Reach, asks: Ask[], timeoutMs = 45_000): Promise<PsReply> {
  return new Promise((resolve, reject) => {
    const { file, args } = command(reach)
    const linux = isLinux(reach), began = Date.now()
    const child = spawn(file, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = '', late = false
    const timer = setTimeout(() => { late = true; child.kill() }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d })
    child.stderr.setEncoding('utf8').on('data', (d: string) => { err = (err + d).slice(-4000) })
    child.on('error', e => { clearTimeout(timer); reject(new Error(`${file} could not start: ${(e as NodeJS.ErrnoException).code ?? 'error'}`)) })
    child.on('close', () => {
      clearTimeout(timer)
      const reply = linux ? parseShReply(out, asks, Date.now() - began) : parseReply(out)
      if (reply) resolve(reply)
      else reject(new Error(late ? `No answer within ${Math.round(timeoutMs / 1000)} s.` : reach.type === 'ssh' ? sshReason(err) : 'The local read ended without an answer.'))
    })
    child.stdin.on('error', () => { /* reported by close */ })
    child.stdin.end(linux ? buildShScript(asks) : buildScript(asks))
  })
}
