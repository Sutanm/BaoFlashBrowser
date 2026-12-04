#Requires -Version 7.0
<#
.SYNOPSIS
  校验本仓库 docs/reports/port/ 下 4 篇镜像与 D:\port-archive 原件的正文是否一致。

.DESCRIPTION
  这 4 篇 156 移植报告刻意在两处各留一份（发布入口 + 产品仓库），正文必须逐字节相同，
  只允许顶部的同步说明块不同。校验时会把 <!-- mirror-sync:begin --> 到
  <!-- mirror-sync:end --> 之间的内容剥掉、统一换行，再比 SHA-256。

  退出码：0 = 全部一致；1 = 有漂移或缺文件。

.PARAMETER PortArchive
  port-archive 仓库根目录，默认 D:\port-archive。

.PARAMETER Legacy
  老项目仓库根目录，默认 D:\java_workspace\BaoFlashBrowser。

.PARAMETER Fix
  保留参数占位：本脚本只校验，不自动改写（避免把某一侧的错误静默覆盖到另一侧）。

.EXAMPLE
  pwsh -File docs/scripts/check-mirrors.ps1
  pwsh -File docs/scripts/check-mirrors.ps1 -PortArchive 'E:\port-archive'
#>
[CmdletBinding()]
param(
  [string]$PortArchive = 'D:\port-archive',
  [string]$Legacy = 'D:\java_workspace\BaoFlashBrowser',
  [switch]$Fix
)

$ErrorActionPreference = 'Stop'

if ($Fix) {
  Write-Warning '-Fix 未实现：镜像校验只报不改，避免把错误的一侧静默覆盖另一侧。'
}

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$rootFull = [System.IO.Path]::GetFullPath($root)

# 本仓库文件 -> 对方仓库里的对应文件
$pairs = @(
  @{ Next = 'docs\reports\port\2026-12-04-142-to-156-api-ipc.md';    Repo = 'port-archive'; Other = (Join-Path $PortArchive 'docs\142-to-156-api-ipc.md') },
  @{ Next = 'docs\reports\port\2026-12-04-156-flash-ingame.md';      Repo = 'port-archive'; Other = (Join-Path $PortArchive 'docs\156-ingame-report.md') },
  @{ Next = 'docs\reports\port\2026-12-04-debugging-methodology.md'; Repo = 'port-archive'; Other = (Join-Path $PortArchive 'docs\debugging-methodology.md') },
  @{ Next = 'docs\reports\port\2026-12-04-skip-orb-port-trap.md';    Repo = 'port-archive'; Other = (Join-Path $PortArchive 'docs\skip-orb-port-trap.md') },
  @{ Next = 'docs\discussions\2026-11-26-next-to-legacy-design-feedback.md'; Repo = 'legacy'; Other = (Join-Path $Legacy 'docs\2026-11-26-next-to-legacy-design-feedback.md') }
)

$syncRe = [regex]'(?s)<!--\s*mirror-sync:begin\s*-->.*?<!--\s*mirror-sync:end\s*-->'
# 两侧的仓库布局不同，同一篇文档里的相对链接目标本来就可以不一样
# （例如 156-ingame-report.md 在 port-archive 叫这个名字，在 Next 叫 2026-12-04-156-flash-ingame.md）。
# 因此比对的是「散文」：链接目标统一归一化掉，只保留链接文本。
$linkTargetRe = [regex]'\]\([^)]*\)'

function Get-NormalizedHash([string]$Path) {
  $text = [System.IO.File]::ReadAllText($Path)
  $text = $syncRe.Replace($text, '')
  $text = $linkTargetRe.Replace($text, '](#)')
  $text = $text -replace "`r`n", "`n"
  $text = $text.TrimEnd()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { return ([System.BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '') }
  finally { $sha.Dispose() }
}

$drift = 0
$rows = foreach ($p in $pairs) {
  $n = Join-Path $rootFull $p.Next
  $a = $p.Other

  $nOk = Test-Path -LiteralPath $n
  $aOk = Test-Path -LiteralPath $a

  if (-not $nOk -or -not $aOk) {
    $drift++
    [pscustomobject]@{
      File   = Split-Path -Leaf $p.Next
      Repo   = $p.Repo
      State  = if (-not $nOk) { 'MISSING(next)' } elseif (-not $aOk) { 'MISSING(other)' } else { 'MISSING' }
      Next   = if ($nOk) { 'present' } else { '-' }
      Other  = if ($aOk) { 'present' } else { '-' }
    }
    continue
  }

  $hn = Get-NormalizedHash $n
  $ha = Get-NormalizedHash $a
  if ($hn -ne $ha) { $drift++ }
  [pscustomobject]@{
    File    = Split-Path -Leaf $p.Next
    Repo    = $p.Repo
    State   = if ($hn -eq $ha) { 'OK' } else { 'DRIFT' }
    Next    = $hn.Substring(0, 12)
    Other   = $ha.Substring(0, 12)
  }
}

"port-archive : $PortArchive"
"legacy       : $Legacy"
"mirrors      : $($pairs.Count)"
$rows | Format-Table -AutoSize | Out-String -Width 200

if ($drift -gt 0) {
  "DRIFT: $drift 对不一致。处置：先确认哪一侧是编辑源（port-archive 的四篇以 port-archive 为源，"
  "next-to-legacy 一篇以本仓库为源），把正文整段同步过去，保留各自的 <!-- mirror-sync:begin/end --> 说明块。"
  exit 1
}
"OK: $($pairs.Count) 对镜像正文完全一致。"
exit 0
