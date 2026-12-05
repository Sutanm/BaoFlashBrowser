# 0008（无边框缩放带 DPI）A/B 结论：v45 上不必要，可整条删

- 日期：2026-12-04
- 判据来源：**事先写死**在 [问题与解决方案 §P0-b](2026-12-02-kernel-patch-problems-and-fixes.md)
- 环境：Windows，**DPI 144 = 150% 缩放**，物理 1707×1067
- 补丁：[`0008-frameless-resize-band-dpi.patch`](../kernel/0008-frameless-resize-band-dpi.patch)

---

## 0. 结论

**0008 在 v45 上不必要，整个删掉。**

依据是判据第一条：*「A 组边缘 ≥5 物理像素、四角在 5px 处能命中 → 0008 在 v45 上不必要，整个丢」*。
实测 stock Electron 45.5.0 在 150% 下四边最窄 **5 px**、均值 6.2 px，已达标。

---

## 1. A/B 取样

窗口：`frame:false` + `useContentSize:true`，请求内容 400×300。
方法：对真实 HWND 发 `WM_NCHITTEST`（`0x0084`），逐点读返回值；
`HTCLIENT(1)` 视为"不是缩放带"，`HTLEFT(10)/HTRIGHT(11)/HTTOP(12)/HTBOTTOM(15)` 视为命中。
取样点：每边从窗口矩形边缘向内 1–16 物理像素。

### 结果（物理像素 @150%）

| 边 | stock 45.5.0 | 我们 142（+0008） |
|---|---|---|
| 左 | 6 px | 7 px |
| 右 | 7 px | 8 px |
| 上 | **5 px** | 7 px |
| 下 | 7 px | 8 px |
| **最小值** | **5 px** | 7 px |
| **均值** | **6.2 px** | 7.5 px |

### 逐点明细（stock 45.5.0）

```
L  1:HTLEFT  2:HTLEFT  3:HTLEFT  4:HTLEFT  5:HTLEFT  6:HTLEFT            ← 到 6 为止
R  1..7:HTRIGHT                                                          ← 到 7 为止
T  1:HTTOP   2:HTTOP   3:HTTOP   4:HTTOP   5:HTTOP                        ← 到 5 为止
B  1..7:HTBOTTOM                                                          ← 到 7 为止
```

### 一个重要的附带发现：v45 已经有"外侧命中带"

| 内核 | 请求内容 | 实际窗口矩形 | 客户区 |
|---|---|---|---|
| stock 45.5.0 | 400×300 | **414×309** | 399×301 |
| 我们 142（+0008） | 400×300 | 400×300 | 400×300 |

stock 45 的窗口比内容**每边多出 7–8 物理像素**，这正是
[Electron 层补丁面 §8](port/2026-11-30-electron-layer-patch-surface.md) 预测的
`WinFrameView::ResizingBorderHitTest()` 外部命中带路径（我们 142 上缺的 #50706）。

⇒ **v45 用"窗口向外扩一圈"的方式拿到了更宽的命中带**，而 0008 在 142 上是"按 DPI 放大内侧带宽"。
两者达到的效果接近（7–8 px vs 5–7 px），**但 v45 的做法不需要任何补丁**。

> 注意：stock 比我们**多 1 px 的是上边之外的三边**，且它靠的是窗口变大；
> 若将来有人抱怨"窗口比内容大一圈"，那是 #50706 的外部命中带设计，不是缺陷。

---

## 2. 为什么这条补丁本来就该被怀疑

补丁注释写的机制是：

> `kResizeInsideBoundsSize` 以 DIP 定义，但高 DPI 下命中测试的点按设备像素到达

**这句话是错的**，[补丁面 §4](port/2026-11-30-electron-layer-patch-surface.md) 已证明：
`DesktopWindowTreeHostWin::GetNonClientComponent` 在 142/156/159 三版都先 `ClientToDIPPoint()` 转 DIP。

本次 A/B 又从行为侧确认了一遍：**v45 根本不需要这个补丁就有 ≥5 px 的带宽**。
所以当年"142 上实测 4 px → 7 px"的效果是真的，但**解释是错的**，
而且这个缺陷在 v45 上已经不存在了。

---

## 3. 这条对 156 补丁面的影响

| | 142 时代 | 156 时代 |
|---|---|---|
| Electron 层补丁 | 61 行 / 3 文件 | 0010/0011（≈10 行）+ 0012（+46 行） |
| 0008 | +16/−2 行 | **删** |

**156 上不需要搬 0008。** 补丁面因此少一条。

---

## 4. 复跑方法

探针在 `app/.cache/probe-0008/`（已被 `.gitignore` 覆盖，未入库）：

| 文件 | 作用 |
|---|---|
| `window-host.js` | 建 `frame:false` 窗口，把 HWND/尺寸写进 json，等外部取样完成 |
| `hit-test.ps1` | 对 HWND 发 `WM_NCHITTEST`，输出每点 HT 码 |

```powershell
$exe = '<electron.exe>'
# 1) 起窗口（它会把 hwnd 写到 host.json 并等 .done）
Start-Process $exe -ArgumentList 'app\.cache\probe-0008\window-host.js','host.json'
# 2) 取样（关键：取样脚本自己在本进程里 Add-Type，不要从 Electron 子进程 spawn）
#    见 probe-0008-resize-band.js 里踩过的坑
# 3) 结束：New-Item host.json.done
```

**踩过的坑（都记下来）**：

1. **`GetDpiForSystem()` 对 DPI-unaware 进程返回 96**。我第一次据此以为系统是 100%，
   实际是 150%（`GetDpiForSystem` 需先 `SetProcessDpiAwarenessContext`；
   也可以直接看 Electron 的 `screen.getPrimaryDisplay().scaleFactor` = 1.5）。
2. **`pwsh -Command` 传 JSON 参数会被 shell 解析**（`[` 触发解析错误）。改成写文件、或改用 `-File`。
3. **`-File script.ps1 -hwnd 123` 的命名参数在 `-File` 模式下不生效**（报"缺少自变量"）。
   最稳的是把取样逻辑放在**同一个进程内**完成，不 spawn。
4. **`$host` 是 PowerShell 只读变量**，不能当自己的变量名。
5. 从 Electron 主进程 `execFileSync('pwsh', ...)` 会因 `Add-Type` 冷启动而超时（实测 `Add-Type` 本身约 1.3 s）。
