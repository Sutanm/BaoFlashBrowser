# 许可文件来源

许可文件来自当前自编译 Electron 45.6.1 / Chromium 156.0.8078.129 的源码树。构建来源见[内核补丁记录](../../docs/kernel/README.md#0-当前运行时唯一权威数值)。

| 文件 | 来源 | 说明 |
| --- | --- | --- |
| `LICENSES.chromium.html` | 同一源码树的 `tools/licenses/licenses.py credits --target-os=win <输出文件>` | Chromium 第三方许可 |
| `LICENSE.electron` | 同一源码树下的 `electron/LICENSE` | Electron 本体许可（MIT） |

## 来源锚（打包门禁读这里）

[`PROVENANCE.json`](PROVENANCE.json) 记着上面两份文件的 SHA-256 和它们所属的内核版本。
Git 检出时保留两份文件的原始字节，供打包校验 SHA-256。
`scripts/pack-win.cjs` 会三方对齐：**来源锚 ↔ 运行时清单 `kernel.versions` ↔ 产物 EXE 实测版本**，
任何一处不一致就拒绝打包。这正是「142 的 Chromium credits 打进 156 的包」能被当场发现的地方
（旧实现只查"文件存在且非空"）。

换内核时，三处必须一起改：

1. `licenses/LICENSES.chromium.html` 与 `licenses/LICENSE.electron`（重新从内核源码树生成/取出）；
2. `licenses/PROVENANCE.json`（新的 SHA-256 与内核版本）；
3. `scripts/runtime-manifest.json` 的 `kernel.versions`。

## 142 基线许可文件的历史提取方式

```powershell
$zip = Get-ChildItem "$env:LOCALAPPDATA\electron\Cache" -Recurse -Filter "electron-v39.8.10-win32-x64.zip" | Select-Object -First 1
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead($zip.FullName)
foreach ($entry in $archive.Entries) {
  if ($entry.Name -eq 'LICENSES.chromium.html') {
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, "$PWD\licenses\LICENSES.chromium.html", $true)
  }
  if ($entry.Name -eq 'LICENSE') {
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, "$PWD\licenses\LICENSE.electron", $true)
  }
}
$archive.Dispose()
```
