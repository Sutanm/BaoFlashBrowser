#requires -Version 7
<#
真实按键端到端探针：F12 到底有没有唤出 DevTools（2026-12-06）。

为什么不能只靠冒烟用例：用例用 `webContents.sendInputEvent()` 把按键**直接投进页面视图**，
绕过了「OS 键盘 → 前台窗口 → 焦点视图」这条真实链路。用户是按键盘的，所以只有真实按键能
回答"我按 F12 为什么没反应"。

判据用**远程调试端口**（`--remote-debugging-port`）而不是截图：DevTools 一旦打开，Chromium
会把它作为 `devtools://` target 列在 `/json` 里，与停靠/浮窗形态无关，也不受窗口遮挡影响。

用法：
  cd app
  $env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
  pwsh -File scripts\probe-f12-realkey.ps1
#>
param(
  [string]$Executable = $env:ELECTRON_EXEC_PATH,
  [string]$AppRoot = (Split-Path -Parent $PSScriptRoot),
  [int]$Port = 9333
)

$ErrorActionPreference = 'Stop'

Add-Type -Namespace BaoProbe -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);

[DllImport("user32.dll", SetLastError = true)]
public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

[StructLayout(LayoutKind.Sequential)]
public struct INPUT { public uint type; public InputUnion U; }
[StructLayout(LayoutKind.Explicit)]
public struct InputUnion {
  [FieldOffset(0)] public MOUSEINPUT mi;
  [FieldOffset(0)] public KEYBDINPUT ki;
  [FieldOffset(0)] public HARDWAREINPUT hi;
}
[StructLayout(LayoutKind.Sequential)]
public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
[StructLayout(LayoutKind.Sequential)]
public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
[StructLayout(LayoutKind.Sequential)]
public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

public const uint INPUT_KEYBOARD = 1;
public const uint KEYEVENTF_KEYUP = 0x0002;

public static void Key(ushort vk) {
  var down = new INPUT { type = INPUT_KEYBOARD };
  down.U.ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = 0, time = 0, dwExtraInfo = IntPtr.Zero };
  var up = new INPUT { type = INPUT_KEYBOARD };
  up.U.ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = KEYEVENTF_KEYUP, time = 0, dwExtraInfo = IntPtr.Zero };
  var sent = SendInput(2, new[] { down, up }, Marshal.SizeOf<INPUT>());
  if (sent != 2) throw new InvalidOperationException("SendInput 失败，错误码 " + Marshal.GetLastWin32Error());
}

public static void Click(int x, int y) {
  SetCursorPos(x, y);
  var down = new INPUT { type = INPUT_KEYBOARD };
  down.type = 0;
  var a = new INPUT { type = 0 };
  a.U.mi = new MOUSEINPUT { dx = x, dy = y, mouseData = 0, dwFlags = 0x0002, time = 0, dwExtraInfo = IntPtr.Zero };
  var b = new INPUT { type = 0 };
  b.U.mi = new MOUSEINPUT { dx = x, dy = y, mouseData = 0, dwFlags = 0x0004, time = 0, dwExtraInfo = IntPtr.Zero };
  SendInput(2, new[] { a, b }, Marshal.SizeOf<INPUT>());
}
'@

if (-not $Executable) { throw '请设置 ELECTRON_EXEC_PATH 或 -Executable。' }
if (-not (Test-Path $Executable)) { throw "找不到运行时：$Executable" }

$profile = Join-Path $env:TEMP ("bao-f12-probe-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $profile -Force | Out-Null

$script:start = Get-Date
function Log([string]$line) {
  Write-Host ("{0,6} ms  {1}" -f [int]((Get-Date) - $script:start).TotalMilliseconds, $line)
}

function Get-Targets {
  try { return (Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 3) } catch { return @() }
}
function Test-DevTools([array]$targets) {
  return @($targets | Where-Object { $_.url -like 'devtools://*' }).Count -gt 0
}

$env:BAO_SMOKE_FOREGROUND = '1'
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

$proc = Start-Process -FilePath $Executable `
  -ArgumentList @($AppRoot, "--user-data-dir=$profile", "--remote-debugging-port=$Port") -PassThru

try {
  $deadline = (Get-Date).AddSeconds(40)
  $win = $null
  while ((Get-Date) -lt $deadline) {
    $win = Get-Process -Id $proc.Id -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 }
    if ($win) { break }
    Start-Sleep -Milliseconds 300
  }
  if (-not $win) { throw '应用窗口没起来。' }
  Log ("窗口已起：{0}" -f $win.MainWindowTitle)

  $targets = @()
  $deadline = (Get-Date).AddSeconds(40)
  while ((Get-Date) -lt $deadline) {
    $targets = Get-Targets
    if (@($targets).Count -gt 0) { break }
    Start-Sleep -Milliseconds 300
  }
  Log ("调试目标 {0} 个" -f @($targets).Count)
  foreach ($t in @($targets)) { Log ("  target: {0} {1}" -f $t.type, $t.url) }

  Start-Sleep -Seconds 3
  Log ("DevTools 初始：" + (Test-DevTools $targets))

  # 真实用户动作：把窗口拉到前台 → 点一下页面（焦点进页面视图）→ 按 F12。
  [BaoProbe.Native]::ShowWindow($win.MainWindowHandle, 9) | Out-Null
  [BaoProbe.Native]::SetForegroundWindow($win.MainWindowHandle) | Out-Null
  Start-Sleep -Milliseconds 800
  Log ("前台窗口是否本应用：" + ([BaoProbe.Native]::GetForegroundWindow() -eq $win.MainWindowHandle))

  for ($i = 1; $i -le 3; $i++) {
    [BaoProbe.Native]::Key(0x7B)   # VK_F12
    Log ("第 {0} 次按 F12" -f $i)
    Start-Sleep -Seconds 3
    $targets = Get-Targets
    $open = Test-DevTools $targets
    Log ("  → DevTools 打开：{0}（targets {1}）" -f $open, @($targets).Count)
    if ($open) { foreach ($t in @($targets)) { Log ("     {0} {1}" -f $t.type, $t.url) } }
  }
} finally {
  Start-Sleep -Milliseconds 500
  if (-not $proc.HasExited) { $proc.CloseMainWindow() | Out-Null; Start-Sleep -Seconds 2 }
  if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $profile -ErrorAction SilentlyContinue
}
