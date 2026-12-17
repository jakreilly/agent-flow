# Draws the fleet view's icon: an orchestrator node joined to three child nodes,
# in the view's state colours (green orchestrator; blue working, purple on a job,
# amber waiting) on a dark rounded square. Writes:
#   assets/fleet.ico            16, 20, 24, 32, 40, 48, 64, 128 and 256 px (bitmap frames; PNG at 256)
#   assets/fleet-icon-192.png   page icon and phone Home Screen icon
#   assets/fleet-icon-512.png
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File tools\make-fleet-icon.ps1
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$out = Join-Path (Split-Path -Parent $PSScriptRoot) 'assets'
New-Item -ItemType Directory -Force -Path $out | Out-Null

function Color($hex) { [System.Drawing.ColorTranslator]::FromHtml($hex) }

function Draw([int]$n) {
  $bmp = New-Object System.Drawing.Bitmap $n, $n, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.PixelOffsetMode = 'HighQuality'
  $g.Clear([System.Drawing.Color]::Transparent)
  $s = $n / 256.0
  # Background: dark rounded square (a common app-icon shape).
  $r = 56 * $s
  $bg = New-Object System.Drawing.Drawing2D.GraphicsPath
  $bg.AddArc(0, 0, 2 * $r, 2 * $r, 180, 90)
  $bg.AddArc($n - 2 * $r, 0, 2 * $r, 2 * $r, 270, 90)
  $bg.AddArc($n - 2 * $r, $n - 2 * $r, 2 * $r, 2 * $r, 0, 90)
  $bg.AddArc(0, $n - 2 * $r, 2 * $r, 2 * $r, 90, 90)
  $bg.CloseFigure()
  $g.FillPath((New-Object System.Drawing.SolidBrush (Color '#0b0d12')), $bg)
  # Small sizes get thicker lines and bigger nodes so the shape survives.
  $small = $n -le 24
  $lineW = $(if ($small) { 22 } else { 14 }) * $s
  $top = @{ x = 128; y = 70; r = $(if ($small) { 36 } else { 30 }) }
  $kids = @(
    @{ x = 58;  y = 186; c = '#4ea1ff' },
    @{ x = 128; y = 186; c = '#b58cff' },
    @{ x = 198; y = 186; c = '#ffb547' }
  )
  $kr = $(if ($small) { 30 } else { 26 })
  $pen = New-Object System.Drawing.Pen (Color '#5b6478'), $lineW
  $pen.StartCap = 'Round'; $pen.EndCap = 'Round'
  foreach ($k in $kids) { $g.DrawLine($pen, [float]($top.x * $s), [float]($top.y * $s), [float]($k.x * $s), [float]($k.y * $s)) }
  $dot = {
    param($x, $y, $rad, $hex)
    $g.FillEllipse((New-Object System.Drawing.SolidBrush (Color $hex)), [float](($x - $rad) * $s), [float](($y - $rad) * $s), [float](2 * $rad * $s), [float](2 * $rad * $s))
  }
  & $dot $top.x $top.y $top.r '#3ecf8e'
  foreach ($k in $kids) { & $dot $k.x $k.y $kr $k.c }
  $g.Dispose()
  return $bmp
}

function PngBytes($bmp) {
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  return , $ms.ToArray()
}

# A classic icon frame: BITMAPINFOHEADER (height doubled), 32-bit BGRA rows bottom-up, then an empty AND mask.
function DibBytes($bmp) {
  $n = $bmp.Width
  $ms = New-Object System.IO.MemoryStream
  $w = New-Object System.IO.BinaryWriter $ms
  $w.Write([uint32]40); $w.Write([int32]$n); $w.Write([int32](2 * $n))
  $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]0)
  $maskRow = [int]([Math]::Ceiling($n / 32.0) * 4)
  $w.Write([uint32]($n * $n * 4 + $maskRow * $n)); $w.Write([int32]0); $w.Write([int32]0); $w.Write([uint32]0); $w.Write([uint32]0)
  $rect = New-Object System.Drawing.Rectangle 0, 0, $n, $n
  $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $row = New-Object byte[] ($n * 4)
  for ($y = $n - 1; $y -ge 0; $y--) {
    [System.Runtime.InteropServices.Marshal]::Copy([IntPtr]($data.Scan0.ToInt64() + $y * $data.Stride), $row, 0, $n * 4)
    $w.Write($row)
  }
  $bmp.UnlockBits($data)
  $w.Write((New-Object byte[] ($maskRow * $n)))
  $w.Flush()
  return , $ms.ToArray()
}

# Multi-size .ico: ICONDIR, one ICONDIRENTRY per size, then the frames (bitmaps; PNG for 256 px).
$sizes = 16, 20, 24, 32, 40, 48, 64, 128, 256
$frames = foreach ($n in $sizes) { $b = Draw $n; if ($n -ge 256) { , (PngBytes $b) } else { , (DibBytes $b) }; $b.Dispose() }
$ms = New-Object System.IO.MemoryStream
$w = New-Object System.IO.BinaryWriter $ms
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $n = $sizes[$i]; $len = $frames[$i].Length
  $w.Write([byte]($n % 256)); $w.Write([byte]($n % 256))   # 256 is written as 0
  $w.Write([byte]0); $w.Write([byte]0)                       # palette, reserved
  $w.Write([uint16]1); $w.Write([uint16]32)                  # planes, bits per pixel
  $w.Write([uint32]$len); $w.Write([uint32]$offset)
  $offset += $len
}
foreach ($f in $frames) { $w.Write($f) }
$w.Flush()
[IO.File]::WriteAllBytes((Join-Path $out 'fleet.ico'), $ms.ToArray())

foreach ($n in 192, 512) {
  $b = Draw $n
  $b.Save((Join-Path $out "fleet-icon-$n.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $b.Dispose()
}
Write-Host "Wrote fleet.ico ($($sizes -join ', ') px) and fleet-icon-192/512.png to $out"
