#Requires -Version 7.0
<#
.SYNOPSIS
  校验 docs/ 下所有 Markdown 的相对链接是否都能解析到真实文件。

.DESCRIPTION
  只做检查，不改文件。用途：移动/重命名文档后确认没有断链。
  规则：
    - 只检查「相对路径」链接；http(s)/mailto/#anchor/绝对路径 一律跳过；
    - 跳过围栏代码块（``` 之间）内的内容——C++ 的 [](bool){} 长得像 Markdown 链接；
    - docs/api/ 整体豁免：那里是上游原文，链接按 Electron 上游文档树书写，本地本来就不存在；
    - app/.tmp/ 整体跳过：那里面是打包/预览的中间产物（win-unpacked 的副本），
      按打包目录深度写相对链接，必然对不上仓库树；它是 gitignore 的，不是交付物。

.PARAMETER Root
  仓库根目录，默认按脚本位置推断（docs/scripts/ 上两级）。

.PARAMETER Path
  只检查指定子目录（相对仓库根），例如 docs/reports。

.EXAMPLE
  pwsh -File docs/scripts/check-links.ps1
  pwsh -File docs/scripts/check-links.ps1 -Path docs/reports
#>
[CmdletBinding()]
param(
  [string]$Root,
  [string]$Path
)

$ErrorActionPreference = 'Stop'

if (-not $Root) {
  $Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
}
$rootFull = [System.IO.Path]::GetFullPath($Root)
$scanRoot = if ($Path) { [System.IO.Path]::GetFullPath((Join-Path $rootFull $Path)) } else { $rootFull }

# 上游原文目录：链接按上游文档树书写，本地不存在是预期行为
$exempt = [System.IO.Path]::GetFullPath((Join-Path $rootFull 'docs\api')) + '\'

$linkRe  = [regex]'\]\(([^)]+)\)'
$fenceRe = [regex]'(?s)```.*?```'

$files = Get-ChildItem $scanRoot -Recurse -File -Filter *.md |
  Where-Object {
    $_.FullName -notmatch '\\\.git\\' -and
    $_.FullName -notmatch '\\node_modules\\' -and
    $_.FullName -notmatch '\\\.workbuddy\\' -and
    $_.FullName -notmatch '\\dist\\' -and
    $_.FullName -notmatch '\\test-results\\' -and
    # app/.cache 是打包/预览的本地产物（gitignore 里已忽略），里面的 NOTICE/licenses
    # 是 win-unpacked 的副本，按打包目录深度写相对链接，必然对不上仓库树。
    $_.FullName -notmatch '\\\.cache\\' -and
    # 同理：app/.tmp 是调试与试打包的中间物（累计曾到 7GB，gitignore 里已忽略），
    # 里面的 win-unpacked 副本带 NOTICE/licenses 的深度相对链接，扫描它只会产生假断链。
    $_.FullName -notmatch '\\\.tmp\\'
  }

$broken   = New-Object System.Collections.Generic.List[string]
$checked  = 0
$exempted = 0

foreach ($file in $files) {
  $self   = [System.IO.Path]::GetFullPath($file.FullName)
  $dir    = [System.IO.Path]::GetDirectoryName($self)
  $rel    = $self.Substring($rootFull.Length).TrimStart('\')
  $isExemptFile = $self.StartsWith($exempt, [System.StringComparison]::OrdinalIgnoreCase)

  $text = [System.IO.File]::ReadAllText($self)

  $fenceSpans = @()
  foreach ($fm in $fenceRe.Matches($text)) { $fenceSpans += ,@($fm.Index, ($fm.Index + $fm.Length)) }

  foreach ($m in $linkRe.Matches($text)) {
    $inFence = $false
    foreach ($sp in $fenceSpans) { if ($m.Index -ge $sp[0] -and $m.Index -lt $sp[1]) { $inFence = $true; break } }
    if ($inFence) { continue }

    $target = ($m.Groups[1].Value.Trim() -split '\s+', 2)[0]
    if ($target -eq '' -or $target -match '^(https?|mailto|file|tel|data):' -or
        $target.StartsWith('#') -or $target.StartsWith('/')) { continue }

    $pathPart = $target
    $hi = $target.IndexOf('#')
    if ($hi -ge 0) { $pathPart = $target.Substring(0, $hi) }

    $checked++
    if ($isExemptFile) { $exempted++; continue }

    $resolved = $null
    try { $resolved = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($dir, $pathPart)) } catch { }
    if (-not $resolved -or -not (Test-Path -LiteralPath $resolved)) {
      $broken.Add("$rel -> $target")
    }
  }
}

"scan root      : $scanRoot"
"md files       : $($files.Count)"
"relative links : $checked (exempt in docs/api: $exempted)"
"broken links   : $($broken.Count)"

if ($broken.Count -gt 0) {
  "--- broken ---"
  $broken | Sort-Object -Unique | ForEach-Object { "  $_" }
  exit 1
}
"OK: no broken relative links."
exit 0
