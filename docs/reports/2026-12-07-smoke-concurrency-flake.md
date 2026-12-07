# 全量冒烟并发抖动：根因与修复（S1 已修复 / 残余未治）

> **状态（2026-12-07 晚）**：S1（叠加层高度慢收敛 → 点击落空 → 面板被误关）**已修复**，
> 改 `app/src/renderer/ShellOverlay.vue` 一处，见 §12。隐藏与前台两种模式都验证过。
> **但全量并发仍会红**：残留一批发生在启动/外壳首帧阶段的抖动（L3），本轮未治，
> 且本轮 A/B 对照受并发提交污染、不可作为成败统计——详见 §12.3 / §12.4。
> §1–§11 是修复前的诊断记录，保留原文以便对照。

2026-12-07 · 起因：`node scripts/test.cjs smoke`（默认隐藏并行、4 并发、41 个文件）跑十几轮里
有近一半会红，且**每次红的文件不同**；单独跑、串行跑、前台跑都全绿。

## 1. 症状数据：全量并发的失败分布

本轮共跑 9 次全量（**全部**是 `--jobs=4`、隐藏模式），累计 9 次用例失败、分布在 5 轮：

| 轮次 | 用时 | 失败文件 | 失败用例 | 报错形态 |
| --- | --- | --- | --- | --- |
| A（20:40） | 185.0 s | `engine-rules` | 引擎面板…起始页不可记住 | `waitFor` 30 s，`panel 叠加层未显示预期控件：记住当前引擎。` |
| B（20:46） | 183.2 s | — | — | 全绿 |
| C | 295.6 s | — | — | 全绿 |
| D | 197.7 s | `favorites` | 拖动排序、拖进文件夹… | `deepEqual` 期望标题、实际拿到 URL |
| D | | `engine-rules` | 同上 | 同上 |
| E | 192.0 s | `engine-rules` | 同上 | 同上 |
| F | 183.8 s | — | — | 全绿 |
| G | 292.7 s | `tab-discard` | 保持活跃只作用于该标签 | `标签 E 没有加载完`（30 s） |
| G | | `bookmark-bar` | 显示规则、页面让位、点击导航 | `waitForSelector('.bookmark-bar')` 10 s 超时 |
| G | | `data-cleanup` | 清除会话 | `locator.fill` 等地址栏 10 s 超时 |
| H | 222.1 s | `tabs` | 拖动中摘到跟随窗口 | 窗口数 2 ≠ 1（跟随窗口没被收掉） |
| H | | `engine-rules` | 同上 | 同上 |
| I | 274.6 s | — | — | 全绿 |

**重点：`engine-rules` 在 9 轮里红了 4 轮**，且报错点完全相同（第 42 行等开关翻到 `true`）。
它不是"某次特别倒霉"，而是有确定机制的抖动手。下面以它为突破口。

## 2. 先排除：不是断言太松/太紧，也不是残留进程

| 假设 | 检查 | 结论 |
| --- | --- | --- |
| 残留 Electron 进程/临时 profile 抢占 | 每轮前后数进程与 `%TEMP%\bao-*` 目录 | 失败轮次与残留无对应关系；成功轮不新增目录 |
| 单实例锁互抢 | 每个用例 `--user-data-dir=<mkdtemp>`（`index.ts:35` 的锁按 userData 分裂） | 排除 |
| 免费端口相撞 | 全部 `listen(0, '127.0.0.1')` | 排除 |
| 构建产物过期 | 用 `fingerprint()` 实算 `build.stamp` | 一轮中确实见过不匹配，但那是因为**另一个会话在改源码**（见 §6），与本抖动无关 |
| 用例超时给小了 | 失败耗时 39–45 s（`waitFor` 默认 30 s） | 超时不是瓶颈，是**条件真的没达成** |

## 3. 决定性现场：面板在、按钮在，但 `aria-checked` 一直是 `false`

给 `helpers.waitFor` 与 `engine-helpers.overlayControl` 装观测（`--require` 注入，
不改仓库文件），在**真实判据**失败那一刻 dump 现场。结果（`.tmp/geom5/r3-target.diag.txt`）：

```
===== OVERLAY CONTROL FAIL :: panel/记住当前引擎 =====
expected: {"attribute":"aria-checked","value":"true","click":false}
now: {"windows":[{"url":"/out/renderer/index.html","children":[
        {"id":5,"visible":true,"overlay":null},
        {"id":3,"visible":true,"overlay":"overlay"}]}],
      "overlays":[{"id":3,"mountedIn":["/out/renderer/index.html"],
        "dom":{"idle":"false","innerHeight":218,"hasPanel":true,
               "panelOffsetParent":true,"shown":true,"hasOverride":false,
               "labels":["Flash 原生播放器","Ruffle 兼容播放器","记住当前引擎"],
               "hit":{"hittable":true,"at":"remember","checked":"false"}}}]}
```

失败点是**第 42 行**（`rememberSwitch('true')`）：第 41 行已经成功找到开关（`aria-checked=false`、
可命中）并点了一下，现在等它翻成 `true`——等了 30 s 没有翻。

三条被证伪的推断：

- **不是视图被摘掉**：叠加层视图 `id=3` 挂在窗口 `contentView.children` 里、`visible:true`、
  `mountedIn` 非空，`panelOffsetParent` 为真——面板真的画出来了，**也不是句柄歧义**
  （全进程只有**一个** `baoOverlay=overlay` 文档）。
- **不是内容切错分支**：`hasOverride:false`，`labels` 里"记住当前引擎"在，
  所以不是"已记住 → 该开关本来就不该在"的那条分支。
- **不是几何问题**（注意这一条）：这份现场里 `innerHeight:218`、`hittable:true`，
  视图高度**是健康的**。所以失败时点击**本该**能落到按钮上。

**这说明存在两种签名，必须分开讲**：

| 签名 | 现场特征 | 机制 | 本轮证据强度 |
| --- | --- | --- | --- |
| **S1 几何未收敛** | 视图高 42–154 px、`elementFromPoint` 为 `null`、面板随后被收起 | §4（已定量、已 A/B 对照） | **强**：可稳定复现、算术可验算 |
| **S2 几何正常但状态没翻** | 视图高 218 px、按钮可命中、`checked` 仍 `false`、`hasOverride:false` | 未定 | **弱**：只抓到 1 次，未复现 |

S2 的候选解释（本轮**未证实**，登记备查）：`ShellOverlay.vue` 的 `submit()` 有
`if (busy.value) return false` 的静默丢弃——若第 41 行那次点击恰好撞上上一个命令在飞，
点击就没了，而用例看到的是"点了没反应"。另一条可能是面板被收起后又被重启（`idle` 与
`revision` 的时序需要更细的采样）。

下文 §4 完整解决 S1；S2 留作遗留项。

## 4. 机制：叠加层视图高度靠「测量→setBounds→再测量」收敛，而隐藏窗口里这个循环被节流

### 4.1 观测到的阶梯

直接量视图高度（`.tmp/probe-converge.cjs`，隐藏模式，每轮打开引擎面板后采样 40 s）：

| 轮 | 收敛轨迹（视图高，px） | 收敛耗时 |
| --- | --- | --- |
| 1 | 42 > 58 > 74 > 90 > 106 > 122 > 138 > 154 > 170 > 186 > 201 | **9.4 s** |
| 2 | 同上 11 步 | **10.2 s** |
| 3 | 199（一步到位） | 0.002 s |
| 4 | 199 | 0.002 s |
| 5 | 同上 11 步 | **9.4 s** |
| 6 | 201 | 0.002 s |

面板内容真正需要的高度：实测卡片 `rect` **175 px**，渲染层上报 `175 + 4 + 12 = 191`，
主进程存 `191 + 10 = 201`，因此视口最终是 **199–201 px**（实测两种都出现过）。
`engine-helpers` 的判据要求开关 `hittable`，而开关在卡片里位于 `top≈147, bottom≈165`——
**只要视图只有 42–154 px 高，开关就落在视口外，永远不可命中**。

### 4.2 为什么会爬台阶：一条精确的反馈恒等式

`ShellOverlay.vue:102-109` 用 `ResizeObserver` 观察卡片，把
`card.getBoundingClientRect().height + OVERLAY_TOP_INSET(4) + OVERLAY_INSET(12)` 报给主进程；
主进程 `shell-overlays.ts:881` 的 `resize-panel` 加上 `OVERLAY_GUTTER_BOTTOM(10)` 后
`sync()` → `view.setBounds()`。

而 `overlay-panel.css` 给卡片写的是 `max-height: 100%`（注释里明确说过：写 `height:100%`
会形成"每轮 +12px 的自激循环"）。于是**视图高度同时是卡片的约束、又是下一次测量的结果**，
实测存在严格恒等式 `card = innerHeight - 10`，于是每一步：

```
next_bounds = card + 4 + 12 + 10 = (innerHeight - 10) + 26 = innerHeight + 16
```

逐帧验算（实测帧 `innerHeight`/`card` 对）：

| innerHeight | card | 上报 | 下一 bounds | Δ |
| --- | --- | --- | --- | --- |
| 42 | 32 | 48 | 58 | **+16** |
| 58 | 48 | 64 | 74 | **+16** |
| … | … | … | … | +16 |
| 154 | 144 | 160 | 170 | **+16** |
| 170 | 160 | 176 | 186 | **+16** |

也就是说：视图一矮，卡片被 `max-height` 压矮，报上去的高度就矮，主进程再据此设一个
**按同样规则仍偏矮**的 bounds；每次净增恰好 16 px（= `4+12+10` 减去被压掉的 10），
要走 11 步才回到不动点 201。**这是确定性的算术，不是随机竞态**——
"随机"的只是它被投递了多少次。

### 4.3 为什么只在隐藏模式触发

| 模式 | 机制 | 10 轮里"超过 8 s 仍不可命中"的轮数 |
| --- | --- | --- |
| `BAO_SMOKE_HIDDEN=1`（默认） | 窗口从不 `show()`，**不合成不上屏**，`ResizeObserver` 的投递被节流 | **5 / 10** |
| `BAO_SMOKE_BACKGROUND=1`（`showInactive` + `opacity:0`） | 窗口真的显示了（只是透明），合成与帧回调正常 | **0 / 6** |

这解释了历史上所有相关记录：**前台 58/58 从不 flake**、`--foreground` 是硬闸门，
以及 [2026-11-25 冒烟 flake §5](2026-11-25-smoke-flake.md) 那条"隐藏窗口里可见性等待会卡"的
推断——它不是"Playwright 的可见性等待有问题"，而是**隐藏窗口里被测界面的几何本身还没稳定**。
§5 当时也写明了"机制仍属推断"；本轮把它坐实了。

### 4.4 点击落空之后还有第二次伤害；而点击一旦落到按钮上就立刻生效

同一轮 `.tmp/probe-hit-ab.cjs`（隐藏模式，6 次点开关）量到：

```
round=1 pos={"x":285,"y":156,"elementAtPoint":null} sankOnButton=false panelBefore height=42 panelAfter=GONE
round=4 pos={"x":285,"y":156,"elementAtPoint":null} sankOnButton=false panelBefore height=42 panelAfter=GONE
round=3 pos={"x":300,"y":156,"elementAtPoint":"remember"} sankOnButton=true  panelBefore height=199 panelAfter=mounted
SUMMARY {"attempts":6,"sankOnButton":2,"sankElsewhere":4,"panelLost":4,"checkedTrue":2}
```

视图只有 42 px 时，`elementFromPoint` 返回 `null`：点击坐标落在**视图内、卡片外的透明投影边距**
（gutter）。主进程 `onFlyoutMouse()`（`shell-overlays.ts:373-383`）把"落在卡片外"一律当成
"用户点了外面"，于是 `close(flyout.kind)` → **面板被收起**。此后用例还在等那颗开关，
而面板已经没了——**等 30 s 也等不回来**。这是"点击丢失"看起来像"随机超时"的真正原因。

再补一组反向对照（`.tmp/probe-stale-render.cjs`，8 轮复刻 engine-rules 第 39–42 行）：

| 轮 | 视图高 | `elementFromPoint` | 点击是否落到按钮 | 结果 |
| --- | --- | --- | --- | --- |
| 1 / 2 / 4 / 5 / 7 | 218 / 218 / 218 / 218 / 218 | `remember` | 是 | `aria-checked` **400 ms 内**变 `true`，主进程与浮层投影一致 |
| 8 | 201（已收敛） | `remember` | 是 | 同 400 ms 内变 `true` |
| **3** | **42** | **`null`** | **否** | 4 s 后仍 `false`，`revision` 停在 9（其余轮是 12–13） |
| **6** | **58** | **`null`** | **否** | 同上 |

这一组同时排除了两个备选解释：

- **不是"渲染层没跟上"**：只要点击真落上去，DOM 在 400 ms 内就翻转，`staleRenderer` 8 轮全为 0；
- **不是"订阅丢了"**：浮层自己查到的 `pinnedEngine` 与外壳投影、以及 DOM 三者一致。

第 3/6 轮还有个可辨认的连带现象：`pressed` 显示 Flash 档为 `true`——**连第 34 行那次"切到
Ruffle"的点击也一起丢了**（同样落在 gutter 里），所以引擎根本没切过去，后面自然全乱。
这说明该机制会连续吃掉同一面板上的多次点击，不是单点偶发。

## 5. 并发不是根因，是放大器

同一份 `engine-rules`，单进程串行跑时**本轮从未失败**：`--only=engine-rules --serial` 连跑
**4/4 全绿**（15.1–15.3 s），`--require` 诊断版单跑 1 次也绿。
而带诊断钩子、被 3 个重型文件压着跑的 **11 轮**里红了 **2 轮**（hook2 的第 1 轮、hook4 的第 3 轮），
其余 9 轮绿——既复现了问题，也说明它**不是**"一跑就红"。并发改变的是**时序预算**：

| 指标 | 单独跑 | 3 个重型文件陪跑 |
| --- | --- | --- |
| `launchApp()`（Playwright 起一次 Electron） | 633 / 643 / 665 ms | 864 / 976 / **1413** ms |
| 导航到标题提交 | 127 / 134 / 141 ms | 140 / 311 / **359** ms |

4 个并发文件 × 每个用例一次应用冷启动 = 同一时刻机器上常常有 3–5 个 Electron 实例
（每个 4–6 个进程）。`ResizeObserver` 那 11 步台阶本来就慢，再叠加 CPU 争抢，
就更容易坐实"30 s 内没收敛"。

**注意 `--jobs` 不是可调参数**：`app/README.md` 已记录 4 并发与 8 并发同量级
（瓶颈是每个文件冷启动一个应用）。本轮 9 轮**全部**是 `--jobs=4`，但耗时在 **183–296 s**
之间浮动（183.2 / 183.8 / 185.0 / 192.0 / 197.7 / 198.9 / 222.1 / 274.6 / 292.7 / 295.6）——
**同一份用例、同样的并发，机器负载不同就能差 1.6 倍**，这本身就是"固定毫秒预算"不可靠的证据。
把并发降到 1 只会沿这条曲线继续变慢（`app/README.md` 记录串行约 173 s 是旧口径下的数，
本轮同样负载下必然更久），且**丢掉后台路径覆盖**——那不是修法。

## 6. 本次调查期间的外部干扰（必须记录，否则数据会被误读）

调查中途有**另一个会话**在同一个工作树里提交代码：

```
21:01:57  2892ffd feat(popup): 跨站子帧用分区 Cookie（CHIPS）…
21:27:58  66e0970 feat(password): P2-UI Phase B 保存密码提示…
```

`git status` 一度显示 `app/src/main/browser-window.ts`、`app/src/main/browser-window/types.ts`
被改动，并新增 `app/src/shared/password-credential.ts`；`out/` 的时间戳随之变化，
`build.stamp` 与 `fingerprint()` 也对不上。所以：

- 本文的**因果结论**（视图高度阶梯 + 隐藏窗口节流）是独立于这些改动成立的——
  它由探针直接测量得出，且 A/B 对照（hidden 5/10 vs background 0/6）不依赖被测功能；
- 但**失败率数字**只能当量级参考：不同轮次跑的可能不是同一份源码。

以后要复现或对比，先 `git stash`/锁定提交，并在同一 `HEAD` 上跑对照。

## 7. 同一根因的其他表现（不是各自独立的小问题）

G/H 两轮里另外 4 个失败文件，检查后都落在同一族"**固定时间窗内等一个依赖帧/时序的条件**"上：

| 文件 | 报错 | 与本文根因的关系 |
| --- | --- | --- |
| `bookmark-bar` | `waitForSelector('.bookmark-bar')` 10 s | Playwright 可见性等待 → 又是"隐藏窗口里等元素可见"，与 §4.3 同一类 |
| `data-cleanup` | 等地址栏 `fill` 10 s | 同上（外壳首帧/输入框可交互的可见性判定） |
| `tab-discard` | `标签 E 没有加载完` 30 s | `openPage()` 等"标题 == 期望且 !loading"；负载下标题提交 127→359 ms 级，但 30 s 仍不该超——现场显示**页面已提交、标题仍是 URL**，属"文档没落地"，与 [flake §9](2026-11-25-smoke-flake.md) 记录的并发加载失败同形 |
| `tabs` | 窗口数 2 ≠ 1 | 拖动回挂是**异步**的（`createBrowserWindow` 建窗 + `adoptTab`），用例只 `setTimeout(1500)` 硬等，负载下建窗 633→1413 ms 量级，1.5 s 不够 |
| `favorites` | 期望标题、实际 URL | `bookmarkPage()` 只等 `!loading`，但负载下 `page-title-updated` 可能晚于 `did-stop-loading`，于是把占位标题（=URL）写进了书签 |

也就是说：**全量并发的"随机失败"不是一个 bug，而是"用例用固定毫秒数等异步收敛"这个结构**
在负载下的必然结果，其中 `engine-rules` 只是最敏感的那一个（它要等 11 步几何收敛）。

## 8. 结论（一句话版）

> **S1（已坐实）**：隐藏模式下窗口不合成，叠加层视图高度依赖「`ResizeObserver` 测量 →
> `resize-panel` → `setBounds` → 再测量」的闭环收敛，每次净增恰好 16 px（`next = inner + 16`）、
> 要 11 步（实测 9.4 s，也见过 10.2 s）；视图高度在收敛完成前小于卡片内容高度（201 px），
> 于是"记住当前引擎"落到视口外 → `elementFromPoint` 为 `null` → 点击打在透明投影边距里 →
> 主进程按"点外面"把面板收起 → 用例等一个**已经消失**的控件直到 30 s 超时。
> 一旦视图已收敛，同一次点击 **400 ms 内**就生效（8 轮对照里 6 轮如此）。
> **这个触发条件是确定的算术，不是随机竞态**；随机的只是"这一轮被投递了多少帧"。
>
> **S2（未定性）**：还有一次现场是几何正常（218 px）、按钮可点，`aria-checked` 仍不翻。
> 只抓到 1 次、未复现，机理未知（候选见 §3 末尾），**不能与 S1 混为一谈**。
>
> 4 并发只是把冷启动与标题提交拉长 1.5–3 倍，让这个慢循环更容易超出用例预算。

## 9. 可复现的最小实验（不改任何仓库文件）

```powershell
cd app
$env:ELECTRON_EXEC_PATH = "$PWD\.runtime\win-x64\electron.exe"
$env:BAO_SMOKE_HIDDEN = '1'          # 复现；改成 background 模式则为对照（0/6）
$env:BAO_SMOKE_TRUST_GESTURE = '1'
node ..\.tmp\probe-converge.cjs      # 打视图高度阶梯与收敛耗时
node ..\.tmp\probe-hit-ab.cjs hidden 6  # 打"点击是否落在卡片上 / 面板是否被收起"
```

判据：`trail` 出现 `42>58>…>201` 的 11 步阶梯即命中本机制；
`SUMMARY` 里 `sankElsewhere`/`panelLost` 非零即证明"点击落空 → 面板被收"。

## 10. 下一步（本轮不做，登记备查）

按"改哪里"分三档，代价递增：

1. **用例侧**（最省事，但治标）：把"等几何/标题稳定"的固定 `setTimeout` 换成轮询
   （`tabs` 的 1500 ms、`favorites` 的标题等待、`bookmark-bar`/`data-cleanup` 的
   `waitForSelector`→DOM 轮询）。参考[flake §3](2026-11-25-smoke-flake.md)已经做过的那次替换。
   **注意 `engine-rules` 不能靠轮询救**：面板被"点外面"收掉之后，条件永远不会再成立，
   加长超时或重试都无效。
2. **界面侧**（治本，需产品判断）：让引擎面板的**首帧高度**就等于内容高度，
   不要靠后续测量收敛。卡片自然高度是确定的（201 px），初始
   `ENGINE_PANEL_INITIAL_HEIGHT = 208` 与实测同量级，说明"收敛"本可避免——
   值得查清为什么首帧测量拿到的是 42 px 而不是 199：`ENGINE_PANEL_INITIAL_HEIGHT` 到底
   有没有被用在 `setPanel()` 的首次 bounds 上，以及 `.overlay-card` 的 `max-height: 100%`
   在视图初建（尚未 `setBounds`）时会不会把卡片压到 32 px。
3. **测试宿主侧**（可选）：`background` 模式（`showInactive` + `opacity:0`）实测 0/6 抖动，
   且仍然"不抢焦点、不进任务栏"。若追求稳定，可评估把默认隐藏模式换成它。
   代价是要重新确认"后台不出帧/被遮挡"那条覆盖是否还在。

顺带值得单独看一眼的两处**产品行为**（本轮只观测、未定性）：

- `onFlyoutMouse()` 把"视图内、卡片外"的点击直接当成"点了外面"并收起飞窗。真机上这个区域
  是可见的投影留白，用户点它通常是想点被压住的页面（`forwardGutterMouse` 也是这么设计的），
  却顺手把飞窗关掉了；两者意图相反，值得确认这是不是想要的行为。
- 面板收起后，同一面板上的后续点击会继续落在 gutter 里被吞掉（§4.4 第 3/6 轮），
  于是"切 Ruffle"这一步也一起失效——真机上表现为"点了几下都没反应"。

## 12. 已实施的修复（2026-12-07 晚，S1）

只改了一个文件：`app/src/renderer/ShellOverlay.vue`（+49 / −5）。**没有动用例、没有动主进程。**

### 12.1 改法

把引擎面板的高度测量从 `getBoundingClientRect().height` 换成 `scrollHeight`，并补上
`QuickSettings.vue` 早已验证过的三件配套：

| 项 | 旧 | 新 | 为什么 |
| --- | --- | --- | --- |
| 测量源 | `panel.getBoundingClientRect().height` | `panel.scrollHeight` | 前者**依赖视图高度**（`max-height:100%`），构成收缩反馈；后者与视图无关 |
| 去重 | 无（每次观察都发） | `lastSentHeight` 差 < 1 就不发 | 防「测量 ↔ setBounds」正反馈（`QuickSettings.vue:64` 记过每秒上万次 IPC） |
| 首帧 | 只靠 `ResizeObserver` 首次回调 | `onMounted` 里先 `measure()` 一次 | 面板是常驻文档、初始就有内容，等回调等于白等一个不稳定周期 |
| 重开 | 沿用上一次基线 | `panel-opened` 时清基线并 `nextTick` 再量一次 | 外壳每次 `setPanel()` 都会先按自己的估算 bounds 设高度；沿用旧基线会被去重跳过，视图永远停在估算值 |

另外加了与 `QuickSettings` 一致的两道护栏：`getClientRects().length === 0`（没有布局盒，即 v-show 隐藏）时跳过，
`contentHeight < 40` 时跳过（防止量到塌陷态）。

### 12.2 验证（都是修复后实测）

| 验证 | 修复前 | 修复后 |
| --- | --- | --- |
| 视图高度收敛轨迹（`probe-converge`，6 轮） | `42>58>74>…>201`，**11 步 / 9.4 s**；6 轮中 3 轮是长阶梯 | **每轮 1 步 / 2–3 ms**，6/6 直接到 203 px |
| 点击是否落在开关上（`probe-hit-ab`，6 次） | `sankOnButton 2/6`、`sankElsewhere 4`、`panelLost 4` | **`sankOnButton 6/6`、`sankElsewhere 0`、`panelLost 0`** |
| 开关最终状态 | `checkedTrue 2/6` | **`checkedTrue 6/6`** |
| `engine-rules` 单跑 | 4/4 绿（本来就绿） | **8/8 绿**（15–16 s） |
| `engine-rules` 全量并发 | 9 轮里红 **4** 轮 | 6 轮里红 **0** 轮 |
| 相关用例组（hidden） | — | `engine-rules` / `engine` / `engine-switch` / `quick-settings` **全绿** |
| **前台硬闸门** `--foreground --serial` | — | **11/11 通过**（含隐藏模式被跳过的 3 条 prewarm 用例） |
| `typecheck` | — | 通过 |

前台那组尤其重要：它证明换成 `scrollHeight` 之后，面板在**真实可见窗口**里的尺寸也正确
（不是只在"不合成"的隐藏窗口里侥幸）。

### 12.3 修复没解决的部分（必须说清）

修完之后全量并发**仍然会红，但换了一批文件**（修复后共 6 轮，全部 `--jobs=4` 隐藏模式）：

| 轮 | 结果 | 失败文件与形态 | 失败阶段 |
| --- | --- | --- | --- |
| 1 | ✖ | `tab-discard`（`标签 E 没有加载完`）、`engine`（`toast 叠加层未显示预期控件`） | 等页面标题 / 等 toast 文档 |
| 2 | ✖ | `bookmark-bar`（`electronApplication.waitForEvent: Target page… has been closed`） | **`launchApp` 启动期** |
| 3 | ✖ | `session-restore`（`electron.launch: Timeout 20000ms`）、`downloads`（等 `地址栏` 10 s） | **启动期 / 外壳首帧** |
| 4 | ✔ | — | — |
| 5 | ✖ | `favorites`（`收藏夹管理页没有打开（或 DOM 没就绪）`；现场 `bao://favorites/` 已加载、标题已是「收藏夹」） | 等内部页 DOM 就绪 |
| 6 | ✔ | — | — |

**6 轮里 3 轮全绿、3 轮各红 1–2 个文件；`engine-rules` 6 轮 0 次失败。**

这批的形态与 S1 完全不同：**没有一次是引擎面板**，全部是「应用启动 / 外壳首帧 / 内部页 DOM 就绪」
这一族——它们与引擎面板无关（我的改动只在叠加层文档、且只在 `panel-opened` 之后执行，
那时应用早已启动完成）。它们属于 §7 归类的那一族「固定时间窗等异步收敛」+ 冷启动争抢，
正是本报告的 **L3 遗留项**。

**所以：S1 已修复并验证；"全量并发不再抖"这个结论本轮不成立，还有一批启动期的抖动没治。**
按失败轮数算，修复前后都在 ~50%（修复前 9 轮红 5 轮、修复后 6 轮红 3 轮）——
**整体失败率没有被这次修复改变**，被改变的只有 `engine-rules` 这个具体机制。

### 12.4 关于本轮 A/B 对照的可信度（重要）

为确认新出现的失败不是我引入的，我曾把本文件回退到修复前、在同样 4 并发下跑 3 轮对照，
结果 **2 轮全绿 / 1 轮失败（`newtab`）**。但这个对照**不足以作为证据**，原因是：

- 对照期间**另一个会话仍在同一工作树里提交**：HEAD 在本次工作期间从 `5cc069a` →
  `84cfb28` → … → `d7cc9e1` → `23:19` 的 `e1abce4` 连续移动（共 6 次提交），
  且工作区一直有未提交改动（`browser-window.ts`、`view-gate.ts`、`favicon.test.cjs` 等）；
- `build.cjs` 按源码指纹重建，所以"修复前 3 轮"与"修复后 6 轮"**很可能编译自不同源码树**；
- 两侧样本都很小（3 vs 6），而该抖动本身就有时高时低的波动（§5：同配置耗时 183–296 s）。

因此我**不声称**"修复降低了整体失败率"，只声称"**S1 这个机制已经不存在了**"——
后者由探针直接测量（11 步 9.4 s → 1 步 2 ms、点击落空 4/6 → 0/6），不依赖跑套件的统计。

要做可信的成败对比，正确做法是：锁定同一个 commit、`git stash` 掉所有其它改动、
交替跑 N 轮（A/B/A/B），且机器上不跑别的重活。


## 11. 遗留项（未解决，别当成已修）

| # | 项 | 状态 |
| --- | --- | --- |
| L1 | **S2 签名**（几何正常但 `aria-checked` 不翻） | 只抓到 1 次，未复现；候选是 `ShellOverlay.vue` 的 `if (busy.value) return false` 静默丢弃点击，**未证实** |
| L2 | 为什么首帧测量拿到 42 px 而不是 199 px | 未查清：`ENGINE_PANEL_INITIAL_HEIGHT=208` 是否真的用在 `setPanel()` 首次 bounds 上、`max-height:100%` 在视图初建时如何约束卡片 |
| L3 | 其余 5 个失败文件 | 已按"固定毫秒等异步收敛"归类（§7），但**未逐个复现**，只是同族推断 |
| L4 | 失败率数字 | 调查期间有另一会话在改同一工作树（§6），本轮 9 轮的失败率只能当量级参考 |
| L5 | `overlay-prewarm-policy` / `overlay-prewarm-hidden` / `devtools-dock-scroll` / `host-restore` / `ruffle-input` 在隐藏模式下 **0.3–0.5 s 就"通过"** | 它们是 `pass 0 / fail 0`——**全部用例被 skip**（前台专用）。全绿不代表覆盖到；`heartbeat` 不属此类（11.2 s / 3 通过，真的跑了） |

**§1–§11 是修复前的诊断（当时未改码）；修复见 §12。**
