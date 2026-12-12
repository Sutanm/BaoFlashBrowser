# 扩展 API 系列验收结论（0026–0033）

日期：2026-12-10
运行时：`A2666889004BF8CFEC0E2941448C3ECA65622CB2CF62E51011E3822D6D006087`（279,443,968 B）
内核树：`0409763fdc`　主仓库：`60611d2`

**结论：脚本平台验收通过。**

---

## 一、交付清单

| 编号 | 内容 | 备注 |
| --- | --- | --- |
| 0026 | `chrome.cookies` | 6 函数 + `onChanged` + 分区键 |
| 0027 | `chrome.contextMenus` | 4 函数 + 右键菜单执行链路 |
| 0028 | `chrome.downloads` | 14 函数 + 事件路由 |
| 0029 | `chrome.commands` | 2 函数 + 设置页改绑 |
| 0030 | `chrome.identity` | 通用 OAuth 半（见第四节验收口径） |
| 0031 | `chrome.runtime.getContexts` | 崩溃修复（原可被任意扩展触发） |
| 0032 | `chrome.action.*` 内核 | 13 函数真实现 |
| 0033 | `chrome.action.*` 应用层 | 工具栏消费徽标/图标状态 |

最初的起点是四项 `ExtensionLoadWarning`（`contextMenus` / `cookies` / `identity` /
`downloads`）。**现在警告为零**——不是靠过滤或 `kFlagInternal` 压掉的，是四项权限
都被真正实现并注册。

---

## 二、验收矩阵

### 平台级（6 项，全过）

| 脚本 | 覆盖 |
| --- | --- |
| `verify-violentmonkey-platform.cjs` | 扩展加载、脚本注入、OOPIF |
| `probe-violentmonkey.cjs` | 暴力猴运行行为 |
| `probe-userscript-platform.cjs` | 用户脚本平台能力 |
| `probe-native-userscripts.cjs` | 原生 `userScripts` API |
| `probe-violentmonkey-settings.cjs` | 弹窗动作、脚本目录/编辑器链接、所有者关闭 |
| `probe-live-userscript-consent.cjs` | 实时脚本授权流程 |

### 扩展 API 级（12 项，全过）

`probe-cookies-conformance` / `probe-extension-context-menus-e2e` /
`probe-extension-downloads`(+`-permission`) / `probe-extension-commands` /
`probe-settings-extension-shortcuts` / `probe-extension-identity`(+`-web-auth`、
`-auth-window`) / `probe-identity-oauth-chain` / `probe-extension-runtime-contexts` /
`probe-extension-action` / `probe-extension-toolbar-action` /
`verify-extension-permissions` / `probe-dnr-redirect-transform`

### 回归

- 单测 **797/797**
- 全量冒烟 **43 文件全过**
- 内核补丁账目：已应用 23 份、待构建 0 份、未采用 12 份

---

## 三、`identity` 的验收口径（**重要**）

**必须说清楚：真实 OAuth provider 没有走过。**

| 维度 | 状态 |
| --- | --- |
| 机制 | ✅ 已证。假 OAuth 服务跑通完整链路：真实 HTTP 302 → DNR 改写 host → 授权窗口在**发出网络请求之前**接住 → 扩展拿到 `?code=` |
| 反向断言 | ✅ 服务端从未收到未改写的回调 |
| 窗口行为 | ✅ 只读来源条（`🔒 host`，不显示 path/查询串）、无 preload、关窗=取消、5 分钟兜底超时 |
| 真实 provider | ❌ **不适用**——当前产品没有云同步，不存在真实调用方 |

所以 `identity` 的验收是**机制级**，不是端到端真实账号级。将来接云时，需要用真实
账号补一次手工验证，那时才算完整。

> 这一点写在这里，是为了避免下一个人误以为「`identity` 验过真实账号」。

---

## 四、已知边界（不影响本次验收）

### 1. `tearoff.test.cjs:893` 是既有 flaky

「拖动期跟随窗口应当置顶」。退回改动前的提交重编再跑同一条仍然会偶发失败，
与本次系列无关。单独重跑可过。

### 2. 静态 `content_scripts` 仍会注入授权窗口

已作为「已知边界」写进代码注释。Chrome 自己的 WebAuthFlow 同样如此——它靠信息条，
我们靠只读来源条。要彻底隔离得进内核改 `ScriptInjectionManager` 与
`user_script_injector.cc` 的判定，属独立内核项。

### 3. 全量冒烟不要与其它探针并发跑

多个探针同时启动会抢同一个 user-data-dir，产生假失败（本轮遇到过两次）。
判断失败前先确认是否并发。

---

## 五、原始问题表（全部收口）

| 类别 | 项目 | 警告 | 现状 |
| --- | --- | --- | --- |
| A | `commands` 命名空间 | 无 | ✅ 0029 |
| B | `action.*` 13 个空壳 | 无 | ✅ 0032 内核 + 0033 应用层 |
| C | `runtime.getContexts` 崩主进程 | 无 | ✅ 0031 |
| E | `tabs.create/remove` | 无 | 既有设计（宿主路由），不动 |
| — | 四项权限警告 | **有** | ✅ 0026–0030 全部实现 |

---

## 六、后续可选工作

1. **真实账号走一遍 VM 的云同步**（唯一必须人工补的一环，当前无云环境不做）
2. **工具栏泛化为扩展 action 列表**——状态链路已就绪（0033），但按钮仍是一个、只服务
   暴力猴。第二个扩展进来时才需要动 `App.vue` 的 `v-for` 与溢出布局
3. **授权窗口的内容脚本隔离**（见第四节第 2 条）
4. `identity` 剩余六个 Chrome 专用函数继续**不声明**——没有账号体系时没有可实现语义，
   Firefox 也只暴露两个

---

## 七、修正记录（2026-12-11 回填）

本文按「只增不改」规则保留原文，正文里的错误数值在此更正：

| 位置 | 原文 | 更正为 | 依据 |
| --- | --- | --- | --- |
| 抬头「运行时」 | 279,443,968 B | **279,448,064 B** | `app/.runtime/win-x64/electron.exe` 实测大小；SHA-256 不变（`A2666889…6087`），与 `runtime-manifest.json` 的 `files` 一致 |

另补两条与本文结论相关、本文当时未写全的账目事实（不影响「脚本平台验收通过」的结论）：

1. 第二节的「已应用 23 份」当时在 `app/scripts/runtime-manifest.json` 的 `kernel.patches` 里
   只登记了 21 份——`0031-156-runtime-get-contexts.patch` 与 `0032-156-extension-action.patch`
   已入 `docs/kernel/` 但漏登记，使 `scripts/kernel-manifest-check.cjs` 的
   「目录内每份 .patch 都必须登记」规则处于失败状态（打包门禁因此是红的）。2026-12-11 已补登记为 23 份，
   与本文一致。
2. `docs/kernel/README.md` §0 当时的大小（279,427,072 B）与补丁范围（止于 0030）同样是旧值，
   已按二进制实测与清单同步。

## 八、内核识别与内置扩展实际授权（2026-12-12 审计修正）

第一节及第五节的四项警告结论适用于权限名称识别。未适配的官方清单在正式内核加载时无未知权限警告。内置 Violentmonkey 的实际权限如下。

| 权限 | 正式运行时复验 |
| --- | --- |
| `contextMenus`、`cookies` | 内置扩展装载后已授权。 |
| `downloads` | 内核下载 API 探针通过。内置清单保留可选权限，默认未授权。 |
| `identity` | 内核通用 OAuth 模拟流程通过。内置扩展清单仍剔除该权限，实际未授权。真实账号及服务商流程待验。 |

清单适配现在先同步暂存文件，再原子替换。损坏或缺失的已安装清单可从经过哈希校验的内置发行包恢复。复验用截断清单模拟旧版写入中断，重启后保留原扩展 ID、已安装脚本与 GM 计数。复验入口为 `app/scripts/verify-extension-permissions.cjs`。

