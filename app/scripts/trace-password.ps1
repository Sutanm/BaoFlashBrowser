# 手动复现脚本：启动带埋点的应用，用户自己操作，事后读日志。
#
# 用法：
#   1. 在这个 PowerShell 里跑：  .\scripts\trace-password.ps1
#   2. 应用打开后，**你自己**去登录 4399 / 7k7k
#   3. 操作完回来按 Ctrl+C，日志路径会打印在最后
#   4. 把日志发我，或直接让我读 `password-trace.log`
#
# 埋点只记事件、阶段、字段**长度**，绝不记明文、绝不记 URL 的 query。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe = if ($env:ELECTRON_EXEC_PATH) { $env:ELECTRON_EXEC_PATH } else { Join-Path $root '.runtime\win-x64\electron.exe' }
if (-not (Test-Path $exe)) { throw "找不到 Electron：$exe（可用 ELECTRON_EXEC_PATH 指定）" }

$profileDir = Join-Path $env:TEMP ("bao-trace-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$traceFile = Join-Path $root 'password-trace.log'
Remove-Item $traceFile -Force -ErrorAction SilentlyContinue

$env:BAO_PASSWORD_TRACE = $traceFile
# 也打开控制台详细输出（含内核事件种类），方便对照
$env:BAO_AUTOFILL_TRACE = '1'

Write-Host ''
Write-Host '========================================' -ForegroundColor Cyan
Write-Host ' 密码链路埋点已启用' -ForegroundColor Cyan
Write-Host '========================================' -ForegroundColor Cyan
Write-Host "  日志：$traceFile"
Write-Host "  配置：$profileDir"
Write-Host ''
Write-Host ' 应用打开后，请**手动**完成一次登录。' -ForegroundColor Yellow
Write-Host ' 操作完回到这里按 Ctrl+C。' -ForegroundColor Yellow
Write-Host ''

try {
  & $exe $root "--user-data-dir=$profileDir"
} finally {
  Write-Host ''
  if (Test-Path $traceFile) {
    $lines = Get-Content $traceFile
    Write-Host "埋点共 $($lines.Count) 行：$traceFile" -ForegroundColor Green
  } else {
    Write-Host '没有产生埋点文件（可能没启用，或没触发任何密码事件）。' -ForegroundColor Yellow
  }
  Write-Host "临时配置保留在：$profileDir" -ForegroundColor DarkGray
}
