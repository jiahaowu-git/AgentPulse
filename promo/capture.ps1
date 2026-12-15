# Promo asset capture: native-zoom real UI screenshots + DOM metrics via BOARD_CAPTURE_* hooks.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File promo\capture.ps1
# ASCII only on purpose: PowerShell 5.1 reads BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$desktop = Join-Path $root 'desktop'
$assets = Join-Path $here 'assets'
$metrics = Join-Path $here 'metrics'
$electron = Join-Path $desktop 'node_modules\.bin\electron.cmd'
New-Item -ItemType Directory -Force -Path $assets | Out-Null
New-Item -ItemType Directory -Force -Path $metrics | Out-Null

function Reset-Env {
  $env:BOARD_CAPTURE = $null
  $env:BOARD_CAPTURE_METRICS = $null
  $env:BOARD_CAPTURE_W = '1920'
  $env:BOARD_CAPTURE_H = '1200'
  $env:BOARD_CAPTURE_SCALE = '1'
  $env:BOARD_CAPTURE_ZOOM = '1'
  $env:BOARD_CAPTURE_FOCUS = $null
  $env:BOARD_CAPTURE_DAY = $null
  $env:BOARD_CAPTURE_DIM = $null
  $env:BOARD_WIDGET_FORCE = $null
  $env:BOARD_WIDGET_CLICK_THROUGH = $null
}

function Invoke-Cap {
  param([string]$Name, [string]$Zoom = '1', [string]$Focus = '', [string]$Day = '', [string]$Dim = '', [string]$View = '')
  Reset-Env
  $env:BOARD_CAPTURE = Join-Path $assets $Name
  $env:BOARD_CAPTURE_METRICS = Join-Path $metrics ([IO.Path]::GetFileNameWithoutExtension($Name) + '.json')
  $env:BOARD_CAPTURE_ZOOM = $Zoom
  $env:BOARD_CAPTURE_FOCUS = $Focus
  $env:BOARD_CAPTURE_DAY = $Day
  $env:BOARD_CAPTURE_DIM = $Dim
  $argList = @('.')
  if ($View) { $argList += $View }
  Push-Location $desktop
  & $electron @argList 2>&1 |
    Select-String -Pattern 'metrics|KPI|focus|dim|heat|saved|failed|Error' |
    ForEach-Object { "  ${Name}: $($_.Line.Trim())" }
  Pop-Location
}

function Invoke-WidgetCap {
  param([string]$Name, [string]$Mode, [string]$Through)
  Reset-Env
  $env:BOARD_CAPTURE = Join-Path $assets $Name
  $env:BOARD_CAPTURE_ZOOM = '3'
  $env:BOARD_WIDGET_FORCE = $Mode
  $env:BOARD_WIDGET_CLICK_THROUGH = $Through
  Push-Location $desktop
  & $electron . --widget-only "--widget-mode=$Mode" 2>&1 |
    Select-String -Pattern 'widget|zoomed|failed|Error' |
    ForEach-Object { "  ${Name}: $($_.Line.Trim())" }
  Pop-Location
}

# --- live view ---
Invoke-Cap -Name 'live.png' -Zoom '1'
Invoke-Cap -Name 'live-kpi.png' -Zoom '1.5' -Focus '.stats'
Invoke-Cap -Name 'live-tools.png' -Zoom '1.5' -Focus '#tool-strip'
Invoke-Cap -Name 'live-stream.png' -Zoom '1.5' -Focus '.panel-list'

# --- usage view ---
Invoke-Cap -Name 'usage.png' -Zoom '1' -View '--usage'
Invoke-Cap -Name 'usage-donut.png' -Zoom '1.5' -Focus '.usage-grid > .usage-card:nth-child(1)' -View '--usage'
Invoke-Cap -Name 'usage-table.png' -Zoom '1.5' -Focus '.usage-grid > .usage-card:nth-child(4)' -View '--usage'
Invoke-Cap -Name 'usage-table-model.png' -Zoom '1.5' -Focus '.usage-grid > .usage-card:nth-child(4)' -Dim 'model' -View '--usage'
Invoke-Cap -Name 'usage-heat.png' -Zoom '1.5' -Focus '.usage-grid > .usage-card:nth-child(3)' -View '--usage'
Invoke-Cap -Name 'usage-heat-day.png' -Zoom '1.5' -Focus '.usage-grid > .usage-card:nth-child(3)' -Day '1' -View '--usage'
Invoke-Cap -Name 'usage-cards.png' -Zoom '1.5' -Focus '.usage-grid > .usage-card:nth-child(5)' -View '--usage'

# --- widget (3x native zoom) ---
Invoke-WidgetCap -Name 'widget.png' -Mode 'full' -Through '0'
Invoke-WidgetCap -Name 'widget-mini.png' -Mode 'mini' -Through '0'
Invoke-WidgetCap -Name 'widget-locked.png' -Mode 'full' -Through '1'

Reset-Env
Get-ChildItem $assets -Filter '*.png' | Sort-Object Name | Select-Object Name, Length | Format-Table -AutoSize
Get-ChildItem $metrics -Filter '*.json' | Sort-Object Name | Select-Object Name, Length | Format-Table -AutoSize
