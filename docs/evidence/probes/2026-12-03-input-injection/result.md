# `sendInputEvent` 的鼠标事件能进 PPAPI 插件进程吗（L2 判定）

2026-12-03 · 更正 [`2026-11-18-140-experiments.md`](../../../archive/2026-11-18-140-experiments.md) §八「探针注意」
（原文：`webContents.sendInputEvent` 不会送到插件进程）。
运行时：`app/.runtime/win-x64/electron.exe`（39.8.10 + 0001–0012 全部内核补丁），
Flash `pepflashplayer64.dll` 29.0.0.171。

## 结论

**鼠标事件进得了 PPAPI 插件进程。** 三件事实一起成立：

1. `sendInputEvent` 的 `mouseDown/mouseUp` 在 Flash 内部产生 `MOUSE_DOWN/MOUSE_UP/CLICK`，坐标 1:1 无误；
2. 同一份 SWF 跑 Ruffle（输入来自 DOM canvas）得到相同计数 —— 对照组通过，排除"探针坏了"；
3. **真正的断点是 user activation**：事件到了、`CLICK` 也派了，但 `stage.displayState = FULL_SCREEN`
   抛 `SecurityError #2152`。当年"必须用真实 `mouse_event` 才过全屏"是这个原因，不是事件没进插件。

误判成因：`Error #2152` 在**缺 `allowfullscreen`** 时也会抛，原 A/B 里"不带 allowfullscreen 的对照"
与"用 `sendInputEvent` 的组"撞了同一个错误码，两个不同原因被并成了一条结论。

## 方法

夹具（新增）：

| 文件 | 作用 |
| --- | --- |
| `app/tests/smoke/fixtures/Mouseprobe.as` | AS3 源：在 `stage` 上计数 move/down/up/click/dblclick，100ms 心跳自增，`ExternalInterface` 暴露 `mouseProbe()` / `resetMouse()` / `armFullscreen(bool)` |
| `app/tests/smoke/fixtures/Mouseprobe.swf` | 编译产物（1764 B，`-default-size 400 300`） |
| `app/tests/smoke/fixtures/mouseprobe.html` | 页面壳，`embed` 位于 (8,8)、400×300 |

探针：`app/scripts/probe-flash-mouse.cjs`。同一进程里跑两组：

- **PPAPI 组**：默认引擎，注入点 (208,158) = embed 中心；先 `sendInputEvent`，再 CDP `Input.dispatchMouseEvent`，
  最后 arm 全屏再点一次；
- **Ruffle 组**：`engine.default=ruffle` 后重开同一页，只跑 `sendInputEvent`，作正面对照。

心跳计数是关键判据：没有它，`move=0` 无法区分"事件没进来"和"SWF 根本没跑"。
（第一版夹具确实三个 0 —— 原因是根 Sprite 的 graphics 命中区没接上事件，见文末"已知坑"。）

## 结果

| 指标 | PPAPI + `sendInputEvent` | PPAPI + CDP `Input` | Ruffle（对照） |
| --- | --- | --- | --- |
| move / down / up / click | **1 / 1 / 1 / 1** | 0 / 1 / 1 / 1 | 1 / 1 / 1 / 1 |
| Flash 侧坐标（注入点 208,158） | 200,150（减 embed 偏移 8,8，1:1） | 200,150 | 200,150 |
| arm 后点击 → `stage.displayState` | **`denied: SecurityError #2152`** | — | — |

CDP 组的 `mouseMoved` 丢失（move=0）但 down/up/click 正常 —— 单发 move 被合并，不影响结论。

原始输出：

```json
{
 "ppapi": {
  "ready": true,
  "diagnostics": { "rect": { "x": 8, "y": 8, "w": 400, "h": 300 }, "atPoint": "flash" },
  "ppapiSendInput": "tick=8 move=1 down=1 up=1 click=1 dbl=0 xy=200,150 fs=idle",
  "ppapiSendInputDomHits": "[\"mousemove@flash\",\"pointerdown@flash\",\"mousedown@flash\",\"mouseup@flash\"]",
  "ppapiCdp": "tick=13 move=0 down=1 up=1 click=1 dbl=0 xy=200,150 fs=idle",
  "armResult": "armed=true",
  "ppapiAfterArmClick": "tick=17 move=0 down=1 up=1 click=1 dbl=0 xy=200,150 fs=denied:SecurityError: Error #2152"
 },
 "ruffle": { "ready": true, "result": "tick=12 move=1 down=1 up=1 click=1 dbl=0 xy=200,150 fs=idle" }
}
```

## 复现

```bash
# 需要 JDK 1.8 + Flex SDK（路径见旧仓 BaoFlashBrowser/tests/flash-probes/README.md）
cd app/tests/smoke/fixtures
"/c/Program Files/Java/jdk-1.8/bin/java.exe" -Xmx1024m -jar "D:/tools/flex-sdk/lib/mxmlc.jar" \
  +flexlib="D:/tools/flex-sdk/frameworks" -target-player=32.0 -swf-version=32 -default-size 400 300 \
  -static-link-runtime-shared-libraries=true \
  -compiler.library-path="D:/tools/flex-sdk/frameworks/libs/player/32.0" \
  -output="Mouseprobe.swf" "Mouseprobe.as"

cd app
ELECTRON_EXEC_PATH="D:/java_workspace/BaoFlashBrowserNext/app/.runtime/win-x64/electron.exe" \
  node scripts/probe-flash-mouse.cjs
```

## 已知坑（写 SWF 夹具会踩）

1. **mxmlc 默认 movie 尺寸 500×375**。缩放到 400×300 后根 Sprite 的 `graphics` 命中区收不到鼠标，
   必须挂 `stage` 监听，或用 `-default-size 400 300` 把两边定成一致（本夹具两条都做了）。
2. **Chromium 会缓存 SWF**。换编译产物后要换文件名或清缓存，否则测的是旧 SWF
   （原文 §八 同句也提过这一点）。

## 对 Agent 输入设计的影响

- `sendInputEvent` 一条通道覆盖 DOM / canvas / PPAPI Flash 三类，坐标 1:1，且**窗口失焦不影响**
  （见同日 [输入路径分层探针](input-paths-layer-split.md)）。
- 不能用它做需要 **user activation** 的操作：Flash 全屏、右键菜单、剪贴板写、文件选择、有声自动播放。
  这类目标只能走真实 OS 输入，或在自编译内核里改激活判定（靶子与 `kFromDebugger` / `IsUserGesture()`
  的关系有关，落点待进 `cr/src` 查证，本文不推断行号）。
