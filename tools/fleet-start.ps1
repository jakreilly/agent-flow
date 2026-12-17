# Start the Agent Flow fleet view hidden, with a token, and serve it on the tailnet.
# Meant for a logon task:
#   powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File tools\fleet-start.ps1
# Idempotent: if something already answers on 127.0.0.1:<port>, it starts nothing.
# The token is read from (or created once in) the token file. It is never printed or logged.
param(
  [int]$Port = 4321,
  [string]$TokenFile = "$HOME\.secrets\fleet-view.token",
  [string]$Hosts = '',          # extra Host names to accept, e.g. 'pcname,pcname.tailnet.ts.net'
  [string]$Tailnet = '',        # this machine's tailnet name; empty = no tailscale serve
  [switch]$NoServe
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'app\dist\fleet.js'
$logDir = Join-Path $HOME '.agent-flow'
$log = Join-Path $logDir 'fleet.log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

if (-not (Test-Path $app)) { Write-Host "Not built: $app. Run: node app\build-fleet.js"; exit 1 }

# The token: 32 hex characters, created once, readable only by this user.
if (-not (Test-Path $TokenFile)) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $TokenFile) | Out-Null
  $bytes = New-Object byte[] 16
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  [IO.File]::WriteAllText($TokenFile, (($bytes | ForEach-Object { $_.ToString('x2') }) -join ''))
  & icacls $TokenFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
  Write-Host "Created a new token file: $TokenFile"
}

# Only a listener on 127.0.0.1 counts: tailscale serve holds the same port on the tailnet address.
$listening = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($listening) {
  Write-Host "127.0.0.1:$Port already answers (pid $($listening[0].OwningProcess)); not starting a second copy."
} else {
  $node = (Get-Command node -ErrorAction Stop).Source
  $argsLine = "`"$app`" --port $Port --token-file `"$TokenFile`""
  if ($Hosts) { $argsLine += " --hosts $Hosts" }
  # cmd.exe redirects the server's output into the log; the server never prints the token.
  Start-Process -FilePath 'cmd.exe' -ArgumentList "/d /c `"`"$node`" $argsLine > `"$log`" 2>&1`"" -WindowStyle Hidden -WorkingDirectory $repo
  Write-Host "Started the fleet view on 127.0.0.1:$Port (log $log)."
}

if ($Tailnet -and -not $NoServe) {
  try {
    & tailscale serve --bg --https=$Port "http://127.0.0.1:$Port" | Out-Null
    Write-Host "Tailnet: https://${Tailnet}:$Port/fleet (open it with tools\fleet-open.ps1)"
  } catch { Write-Host "tailscale serve for $Port did not run: the view answers on this PC only." }
}
