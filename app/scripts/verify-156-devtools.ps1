# 156 DevTools 补丁验证（等 out/Rel 编译完成后跑这一条）
#
# 验两件事：
#   1) 0001：WCO 开着时 openDevTools({mode:'right'}) 是否真的停靠（视口被挤窄）
#   2) 0002：关闭侧停靠 DevTools 后 scrollX 是否为 0（electron#56086）
#
# 用法：
#   pwsh -File app/scripts/verify-156-devtools.ps1
#   pwsh -File app/scripts/verify-156-devtools.ps1 -Exe 'D:\electron-build-156\cr\src\out\Testing\electron.exe'
#
# 判据（先写死，和 docs/reports/2026-12-02-kernel-patch-problems-and-fixes.md 一致）：
#   0002 通过：三次都 OK / scrollXAfter=0
#   0001 通过：WCO 组视口 1100 -> 545（不是 1100 -> 1100）
#   任一不达 → exit 1
param(
  [string]$Exe = 'D:\electron-build-156\cr\src\out\Rel\electron.exe',
  [int]$Repeat = 3
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$repro = Join-Path $repo 'docs\reports\electron-issue-dock-scroll\repro.js'
$wcoProbe = Join-Path $repo 'app\.cache\probe-156-dock\main.js'

function Invoke-Electron {
  param([string]$ExePath, [string]$Script, [hashtable]$Env = @{})
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $ExePath
  $psi.Arguments = "`"$Script`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  # 关键：本机可能带 ELECTRON_RUN_AS_NODE=1，继承过去会让 require('electron') 变成 node
  $psi.EnvironmentVariables.Remove('ELECTRON_RUN_AS_NODE') | Out-Null
  foreach ($k in $Env.Keys) { $psi.EnvironmentVariables[$k] = [string]$Env[$k] }
  $p = [System.Diagnostics.Process]::Start($psi)
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(120000)) { $p.Kill(); throw "超时：$Script" }
  [pscustomobject]@{ Code = $p.ExitCode; Out = $outTask.Result; Err = $errTask.Result }
}

if (-not (Test-Path $Exe)) { Write-Host "找不到 exe：$Exe" -ForegroundColor Red; exit 2 }
Write-Host "内核：$Exe" -ForegroundColor Cyan
Write-Host ("版本：" + (Get-Item $Exe).VersionInfo.FileVersion)
Write-Host ''

# ---------- 1) 0002：横滚 ----------
Write-Host '=== [0002] 关闭侧停靠 DevTools 后 scrollX 应为 0 ===' -ForegroundColor Cyan
$scrollFail = 0
for ($i = 1; $i -le $Repeat; $i++) {
  $r = Invoke-Electron -ExePath $Exe -Script $repro
  $line = ($r.Out -split "`n") | Where-Object { $_ -match 'scrollXAfter=' }
  $verdict = ($r.Out -split "`n") | Where-Object { $_ -match 'REPRODUCED|OK:' }
  $after = if ($line -match 'scrollXAfter=(\d+)') { [int]$Matches[1] } else { -1 }
  $pass = ($after -eq 0)
  if (-not $pass) { $scrollFail++ }
  Write-Host ("  第 {0} 次：scrollXAfter={1}  [{2}]" -f $i, $after, $(if ($pass) { 'PASS' } else { 'FAIL' })) `
    -ForegroundColor $(if ($pass) { 'Green' } else { 'Red' })
  if ($verdict) { Write-Host ("           " + ($verdict -join ' ')) }
}
Write-Host ''

# ---------- 2) 0001：WCO 下右侧停靠 ----------
Write-Host '=== [0001] WCO 开着时 mode:right 是否真的停靠 ===' -ForegroundColor Cyan
$wcoPassed = $false
if (-not (Test-Path $wcoProbe)) {
  Write-Host "  跳过：找不到探针 $wcoProbe（它未入库，见 docs 附录重建）" -ForegroundColor Yellow
} else {
  $r = Invoke-Electron -ExePath $Exe -Script $wcoProbe -Env @{ PROBE_WCO = '1' }
  $line = ($r.Out -split "`n") | Where-Object { $_ -match '@@SUMMARY@@' }
  if ($line) {
    $j = ($line -replace '@@SUMMARY@@ ', '') | ConvertFrom-Json
    $beforeW = $j.before.w
    $afterW = $j.afterOpen.w
    $wcoPassed = ($afterW -lt ($beforeW - 100))
    Write-Host ("  WCO 组：视口 {0} -> {1}   [{2}]" -f $beforeW, $afterW, $(if ($wcoPassed) { 'PASS（已停靠）' } else { 'FAIL（仍被改成 undocked）' })) `
      -ForegroundColor $(if ($wcoPassed) { 'Green' } else { 'Red' })
    Write-Host ("          scrollX {0}/{1}/{2}" -f $j.before.x, $j.afterOpen.x, $j.afterClose.x)
  } else {
    Write-Host "  探针无输出（stderr 前 300 字）：" -ForegroundColor Yellow
    Write-Host ('  ' + $r.Err.Substring(0, [Math]::Min(300, $r.Err.Length)))
  }
}
Write-Host ''

# ---------- 汇总 ----------
Write-Host '=== 汇总 ===' -ForegroundColor Cyan
$ok = ($scrollFail -eq 0) -and $wcoPassed
Write-Host ("  0002 横滚：{0}" -f $(if ($scrollFail -eq 0) { "PASS（$Repeat/$Repeat）" } else { "FAIL（$scrollFail/$Repeat 次未过）" })) `
  -ForegroundColor $(if ($scrollFail -eq 0) { 'Green' } else { 'Red' })
Write-Host ("  0001 停靠：{0}" -f $(if ($wcoPassed) { 'PASS' } else { 'FAIL' })) `
  -ForegroundColor $(if ($wcoPassed) { 'Green' } else { 'Red' })
exit $(if ($ok) { 0 } else { 1 })
