# Write a job status file that the fleet view's Jobs page reads. See docs/JOBS.md.
# Works in Windows PowerShell 5.1 with nothing installed: dot-source it from a job script.
#
#   . .\job-status.ps1
#   $job = Start-JobStatus -Name 'hash photos' -Total 4000 -Unit files -Dir 'D:\jobs' -Task 'Hash photos (one-off)'
#   foreach ($f in $files) { ...; $n++; Update-JobStatus $job -Done $n -Item $f.Name }
#   Complete-JobStatus $job              # or: Stop-JobStatus $job -ErrorText 'disk full'

function Get-JobStamp { (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }

function Write-JobFile($Job) {
  $Job.data.updatedAt = Get-JobStamp
  $tmp = $Job.file + '.tmp'
  [IO.File]::WriteAllText($tmp, ($Job.data | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
  # A reader can hold the file for a moment; a status write must never end the job.
  for ($i = 0; $i -lt 20; $i++) {
    try { Move-Item -LiteralPath $tmp -Destination $Job.file -Force -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 50 }
  }
  $Job.wrote = Get-Date
}

function Start-JobStatus {
  param([Parameter(Mandatory)][string]$Name, [long]$Total, [string]$Unit, [string]$Dir = "$env:USERPROFILE\.agent-flow\progress", [string]$Task, [string]$Chat, [int]$HeartbeatSeconds = 300)
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $slug = ($Name.ToLowerInvariant() -replace '[^a-z0-9]+', '-').Trim('-')
  $data = [ordered]@{ v = 1; name = $Name; state = 'running'; pid = $PID; startedAt = Get-JobStamp; heartbeatS = $HeartbeatSeconds }
  if ($Total) { $data.done = 0; $data.total = $Total }
  if ($Unit) { $data.unit = $Unit }
  if ($Task) { $data.task = $Task }
  if ($Chat) { $data.chat = $Chat }
  $job = @{ file = (Join-Path $Dir "$slug.json"); data = $data; wrote = [datetime]::MinValue }
  Write-JobFile $job
  $job
}

# Call it as often as you like: it writes at most once every 2 s.
function Update-JobStatus {
  param([Parameter(Mandatory, Position = 0)]$Job, [long]$Done, [string]$Item, [ValidateSet('running', 'paused', 'waiting')][string]$State = 'running')
  if ($PSBoundParameters.ContainsKey('Done')) { $Job.data.done = $Done }
  if ($Item) { $Job.data.item = $Item }
  $changed = $Job.data.state -ne $State
  $Job.data.state = $State
  if ($changed -or ((Get-Date) - $Job.wrote).TotalSeconds -ge 2) { Write-JobFile $Job }
}

function Complete-JobStatus {
  param([Parameter(Mandatory, Position = 0)]$Job, [string]$Item)
  $Job.data.state = 'done'; $Job.data.endedAt = Get-JobStamp
  if ($Item) { $Job.data.item = $Item }
  Write-JobFile $Job
}

function Stop-JobStatus {
  param([Parameter(Mandatory, Position = 0)]$Job, [Parameter(Mandatory)][string]$ErrorText)
  $Job.data.state = 'failed'; $Job.data.endedAt = Get-JobStamp; $Job.data.error = $ErrorText
  Write-JobFile $Job
}
