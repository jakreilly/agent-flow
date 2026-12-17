# Open the fleet view in the default browser, with its token, without printing the token.
#   powershell -NoProfile -File tools\fleet-open.ps1 [-Tailnet pcname.tailnet.ts.net]
# With -Tailnet it opens the tailnet link (the one to send to a phone or add to its Home Screen).
param(
  [int]$Port = 4321,
  [string]$TokenFile = "$HOME\.secrets\fleet-view.token",
  [string]$Tailnet = ''
)
if (-not (Test-Path $TokenFile)) { Write-Host "No token file: $TokenFile. Run tools\fleet-start.ps1 first."; exit 1 }
$t = [IO.File]::ReadAllText($TokenFile).Trim()
$base = if ($Tailnet) { "https://${Tailnet}:$Port" } else { "http://127.0.0.1:$Port" }
Start-Process "$base/fleet?t=$t"
Write-Host "Opened the fleet view at $base/fleet (token from $TokenFile)."
