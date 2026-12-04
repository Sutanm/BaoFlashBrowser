# PPAPI 移植缺口盘点（142 → 156）

日期：2026-12-02
目的：不再靠编译报错逐个撞，先把**真正的剩余工作量**量清楚。

方法：把 142 分支相对 `142.0.7444.265` 的全部修改文件，与 s159 实际移植的集合做差，
再按「是否提到 ppapi/pepper/plugin」「hunk 数」「是否在 Electron 构建图里」三层过滤。

---

## 0. 结论

| 项 | 数字 |
|---|---|
| 142 分支修改文件 | 673 |
| **s159 实际移植** | **64** |
| 未移植 | **639** |
| 其中有 diff 的 | 604 |
| **提到 ppapi/pepper/plugin 的** | **70** |
| 已应用（含本轮） | ~10 |
| **真正剩余** | **约 60 个文件** |

**这 60 个是 PPAPI 能不能真跑起来的实际缺口**，和编译能否通过是两件事。

---

## 1. 为什么之前的判断偏了

此前一直以为 s159 的移植是「完整的，只是需要适配 156」。实测是：

```
s159 ported: 64 / 673
```

s159 只搬了 `ppapi/` 目录和 content 的 pepper 子目录，**修改类文件基本没动**。
所以：

- **编译能过**：因为 156 原文件仍能编（缺的是功能接线，不是语法）
- **跑不起来**：因为 PPAPI 的注册、进程类型、插件枚举这些接线点没接

这也解释了为什么编译到 79% 只有零星几个失败 —— 大多数缺口**不表现为编译错误**。

---

## 2. 70 个 pepper 相关文件，按 hunk 数分档

| 档位 | 数量 | 特征 | 处理方式 |
|---|---|---|---|
| **大**（≥8 hunk） | **3** | 大文件多点插入 | 必须读懂 156 的结构再插 |
| **中**（3–7 hunk） | **17** | 成组改动 | 逐个读，冲突要人工判断 |
| **小**（1–2 hunk） | **50** | 多是头部/枚举加几行 | 补 diff 基本够 |

### 2.1 三个大文件（风险集中处）

| 文件 | hunk | +/− | 内容 |
|---|---|---|---|
| `content/app/content_main_runner_impl.cc` | **16** | +40/−9 | 进程类型注册、`--ppapi-*` 开关、`RunOtherNamedProcessTypeMain` |
| `content/renderer/render_frame_impl.cc` | **11** | +157/−2 | `CreatePlugin()` 的 pepper 分支、`DidCreateScriptContext` |
| `components/printing/renderer/print_render_frame_helper.cc` | **9** | +57/−22 | PPAPI 打印路径 |

### 2.2 中档里最关键的几个

| 文件 | hunk | 说明 |
|---|---|---|
| `content/browser/plugin_service_impl.cc` | 4 | **+97 行**，插件进程管理（`FindOrStartPpapiPluginProcess` 等） |
| `content/browser/plugin_service_impl.h` | 2 | 同上，且把 `plugins_` 从 `WebPluginInfo` 改成 `ContentPluginInfo` |
| `third_party/blink/renderer/modules/plugins/dom_plugin_array.cc` | 5 | 插件列表刷新 |
| `gin/object_template_builder.cc` | 3 | **+118 行**，wrappable 模板（给 PPAPI 对象用） |
| `content/public/browser/content_browser_client.h` | 5 | 客户端钩子 |

### 2.3 小改动的典型（补 diff 即可）

```
webplugininfo.h            2 hunk  +11   加 pepper 枚举/字段
content_switches.{h,cc}    1 hunk  +8    加 kPpapiInProcess / kRegisterPepperPlugins
sandbox/policy/switches.*  1 hunk  +1..4 PPAPI 沙箱类型
ipc/ipc_message_start.h    1 hunk  +1    加 PPAPI 消息起始 ID
content/common/process_type.cc 1 hunk +4 加 PPAPI 进程类型
```

---

## 3. 已完成的部分

| 项 | 状态 |
|---|---|
| `ppapi/` 整树（1,471 文件） | ✅ 从 s159 |
| `content/renderer/pepper`（147） | ✅ |
| `content/browser/renderer_host/pepper`（61） | ✅ |
| `content/ppapi_plugin/`（9） | ✅ 从 142 补 |
| 集成层新增 41 文件 | ✅ 从 142 补 |
| `content/{,app/,child/,browser/,renderer/}BUILD.gn` 的 `enable_ppapi` 块 | ✅ 手工插入 |
| `build/config/unsafe_buffers_paths.txt` 的 `-ppapi/` | ✅ 目录级豁免 |
| `build/build_config.h` NaCl 垫片 | ✅ |
| `content/public/common/webplugininfo.h` | ✅ |
| `content/public/common/content_switches.{h,cc}` | ✅ |
| `content/public/common/content_plugin_info.{h,cc}` | ✅ |
| ipc 层 12 处编译修复 | ✅ |

---

## 4. 一个必须注意的坑（本轮踩过）

`plugin_service_impl.{h,cc}` 我用 `git apply --3way` 后对冲突块「取 theirs」，
结果打破了耦合：

- `kDefaultMaxPpapiProcessesPerProfile` 未定义（定义在另一个未移植的文件里）
- `plugins_` 从 `WebPluginInfo` 变成 `ContentPluginInfo`，但调用方没跟着改

**142 的这些改动是成组的，3-way 只能取到半套。** 已回退。

教训：**对成组改动，要整文件取 142 版本再按 156 适配，不要 3-way 拼**。

---

## 5. 建议的推进顺序

按「依赖被依赖」而不是按 hunk 数：

1. **小改动批量补**（50 个）—— 大多是加枚举/字段/开关，文本插入，冲突少
2. **`gin/object_template_builder.cc`（+118 行）** —— 它是 PPAPI 对象的模板基础，多个文件依赖
3. **`plugin_service_impl.{h,cc}` 整文件取 142 再适配** —— 插件进程管理的核心
4. **`content_main_runner_impl.cc`（16 hunk）** —— 进程类型注册，不做 PPAPI 进程起不来
5. **`render_frame_impl.cc`（11 hunk / +157）** —— 插件创建路径
6. 打印路径（对出帧不影响，可最后）

---

## 6. 对工期的修正

裁决报告 §1.5 把「host 侧 4–5.5 天、ipc 接线 0.1 天」分开估。

实测：

- **ipc 接线**：不止 0.1 天 —— 那两个文件 s159 从没编过，且要恢复 12 处 156 API 差异
- **host 侧**：4–5.5 天这个量级**是对的**，但起点更低（s159 一行没做）

所以 9.6–14.1 天里，**至少 ipc 那一项要上调**，host 侧维持。

---

## 7. 复跑

```powershell
# 未移植清单
git -C D:\electron-build-142\cr\src diff --name-only --diff-filter=M 142.0.7444.265..HEAD > all.txt
git -C D:\s159 diff --name-only > ported.txt
# 差集 = 未移植

# pepper 相关（70 个）
git -C D:\electron-build-142\cr\src diff 142.0.7444.265..HEAD -- <未移植> > np.diff
# 按文件统计 diff 中提到 ppapi|pepper|plugin 的行数

# hunk 数分档见 D:\pepper-hunks.csv
```
