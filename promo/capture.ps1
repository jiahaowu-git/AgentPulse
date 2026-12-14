# Promo asset capture: native-zoom real UI screenshots via BOARD_CAPTURE_* hooks.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File promo\capture.ps1
# ASCII only on purpose: PowerShell 5.1 reads BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$desktop = Join-Path $root 'desktop'
$assets = Join-Path $here 'assets'
$electron = Join-Path $desktop 'node_modules\.bin\electron.cmd'

function Invoke-Cap {
  param([string]$Name, [string]$Focus = '', [string]$Day = '', [string]$View = '')
  $env:BOARD_CAPTURE = Join-Path $assets $Name
  $env:BOARD_CAPTURE_W = '1920'
  $env:BOARD_CAPTURE_H = '1200'
  $env:BOARD_CAPTURE_SCALE = '1'
  $env:BOARD_CAPTURE_ZOOM = '1.5'
  $env:BOARD_CAPTURE_FOCUS = $Focus
  $env:BOARD_CAPTURE_DAY = $Day
  $env:BOARD_CAPTURE_DIM = $null
  $argList = @('.')
  if ($View) { $argList += $View }
  Push-Location $desktop
  & $electron @argList 2>&1 |
    Select-String -Pattern 'focus|shot|heat|failed|Error' |
    ForEach-Object { "  $Name : $($_.Line.Trim())" }
  Pop-Location
}

function Invoke-WidgetCap {
  param([string]$Name, [string]$Mode, [string]$Through)
  $env:BOARD_CAPTURE = Join-Path $assets $Name
  $env:BOARD_CAPTURE_ZOOM = '3'
  $env:BOARD_CAPTURE_FOCUS = $null
  $env:BOARD_CAPTURE_DAY = $null
  $env:BOARD_WIDGET_FORCE = $Mode
  $env:BOARD_WIDGET_CLICK_THROUGH = $Through
  Push-Location $desktop
  & $electron . --widget-only "--widget-mode=$Mode" 2>&1 |
    Select-String -Pattern 'widget|failed|Error' |
    ForEach-Object { "  $Name : $($_.Line.Trim())" }
  Pop-Location
}

Invoke-Cap -Name 'live-tools.png' -Focus '#tool-strip'
Invoke-Cap -Name 'live-stream.png' -Focus '.panel-list'
Invoke-Cap -Name 'usage-table.png' -Focus '#usage-detail-table' -View '--usage'
Invoke-Cap -Name 'usage-heat.png' -Focus '#usage-heatmap' -View '--usage'
Invoke-Cap -Name 'usage-heat-day.png' -Focus '#usage-heatmap' -Day '1' -View '--usage'
Invoke-WidgetCap -Name 'widget.png' -Mode 'full' -Through '0'
Invoke-WidgetCap -Name 'widget-mini.png' -Mode 'mini' -Through '0'
Invoke-WidgetCap -Name 'widget-locked.png' -Mode 'full' -Through '1'

Get-ChildItem $assets -Filter '*.png' |
  Sort-Object LastWriteTime |
  Select-Object Name, Length, LastWriteTime |
  Format-Table -AutoSize
