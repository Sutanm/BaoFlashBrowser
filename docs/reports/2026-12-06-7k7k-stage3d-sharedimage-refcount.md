# 7k7k 皮卡堂「页面已停止响应」的根因与修复（Stage3D 共享图像引用计数）

日期：2026-12-06
涉及内核补丁：[`0003-156-shared-image-refcount-on-layer-teardown.patch`](../kernel/0003-156-shared-image-refcount-on-layer-teardown.patch)
内核提交：`b24d26ab2e72a`（树 `D:\electron-build-156\cr\src`，分支 `bao/156.0.8078.129-ppapi`）
涉及应用改动：`app/tests/smoke/flash.test.cjs` 新增回归用例；`app/scripts/runtime-manifest.json` 同步

---

## 1. 现象

打开 `https://news.7k7k.com/pkt/`（皮卡堂官网，页面内以 `<iframe>` 嵌入
`web.7k7k.com/games/pkt/31/31-599.html` 的游戏），标签显示
**「页面已停止响应，点击重新加载恢复」**，点击重新加载后又反复出现。

同一内核打开 4399 的游戏页（`www.4399.com/flash/...`）完全正常，
这正是当初 4399 验收未能发现该缺陷的原因。

---

## 2. 结论摘要

**这不是"卡死/超时"，而是渲染进程崩溃。** 文案来自 `app/src/main/browser-window.ts:89`
的 `TAB_CRASHED` 常量，它只是在渲染进程已经消失之后贴给标签的状态。

崩溃点：

```
FATAL:gpu\ipc\client\client_shared_image_interface.cc:294
Check failed: client_shared_image->HasOneRef().
→ render-process-gone {"reason":"crashed","exitCode":-2147483645}
```

`-2147483645` = `0x80000003` = `EXCEPTION_BREAKPOINT`，即内核 CHECK 命中。

| # | 根因 | 所在层 | 修法 |
| --- | --- | --- | --- |
| A | 156 把 `viz::TransferableResource` 从「只存 `gpu::Mailbox`」改成「持有 `scoped_refptr<gpu::ClientSharedImage>`」；而 `SharedImageInterface::DestroySharedImage(const SyncToken&, scoped_refptr<>)` 的契约是「接管**最后一份**引用」（实现第一行 `CHECK(HasOneRef())`）。142 时代该前置条件天然成立，PPAPI 移植沿用后不再成立 | 内核（移植语义漂移） | `ColorBuffer::~ColorBuffer()` 按引用计数分两路；`DestroyClientSharedImage()` 统一交接 |
| B | `PepperPluginInstanceImpl::UpdateLayer()` 摘掉 `texture_layer_` 时**不清** `committed_texture_`。142 下它只存 Mailbox 无害，156 下它持着 SharedImage，导致旧 `ColorBuffer` 析构时不是最后一个持有者 | 内核（同上） | 摘图层时一并清空 `committed_texture_` 与其 graphics3d 引用 |
| C | `pepper_graphics_2d_host.cc` 里为修 142 时代「`Make()` 收空指针」而加的 `resource_image` 中间持有，在 156 语义下同样制造了多余持有 | 内核 | 去掉中间持有，直接 `Make(shared_image)` 后 move 进回调 |

**A/B 是崩溃主因，C 是同类隐患。**

---

## 3. 为什么 4399 验收通过、7k7k 必崩

触发器不是「是不是 Flash」，也不是「是不是 3D」，而是 **3D 纹理图层有没有经历「销毁后重建」**。
实测矩阵（同一内核 45.6.1，可见窗口）：

| 场景 | 结果 |
| --- | --- |
| 纯 2D SWF（`probe.swf` / `test.html`） | ✅ 不崩 |
| Stage3D，present 一次（`MProbe.swf`） | ✅ 不崩 |
| Stage3D，持续 present（`S3DProbe.swf`），只加载一次 | ✅ 不崩 |
| **Stage3D 页 → 别的文档 → 再回 Stage3D 页** | ❌ **必崩（exitCode -2147483645）** |
| 7k7k 皮卡堂（资讯页 + 内嵌游戏 iframe + 页内跳转） | ❌ 必崩 |
| 4399 游戏页（单页跑到底） | ✅ 不崩 |

4399 那几个验收游戏是单页跑到底：3D 图层从建立到结束只走一遍生命周期，
`committed_texture_` 还没被新图层覆盖、实例也未被销毁，走不到那条销毁路径。
7k7k 是资讯页 + iframe 游戏 + 页内跳转，**换文档就会摘图层**，于是必崩。

这解释了 `docs/reports/port/2026-12-04-156-flash-ingame.md` 记录的两个 4399 游戏
（msdzls / hxjy）为何都通过：它们的 3D 上下文确实起来了、画面确实正立，
只是没有走到「卸载后重建」。

---

## 4. 两个曾让我们误判的观测约束

这两条是排障时踩过的坑，记录下来避免重犯。

### 4.1 隐藏窗口不触发

冒烟默认（`BAO_SMOKE_HIDDEN=1`）下窗口不可见，3D 图层不真正合成，
**同样的导航序列完全不崩**。只有前台（`--foreground`）才稳定复现。
所以「后台全绿」不能证明这条路径没问题。

### 4.2 `PercentLoaded` 不是 Stage3D 就绪的判据

实测 `PercentLoaded` 在 **1 秒内**就到 100，而那时 `Context3D` 往往还没建立、
纹理图层也不存在；此时导航离开不触发崩溃，用例会**稳定假通过**。
必须再停留一段时间（本仓库取 6 秒）让 3D 真正出帧。

另外，崩溃发生在**离开**那一步，应用随后的导航会为标签重建新的 `WebContents`，
旧视图连同其崩溃态一起被替换——只断言「最终视图 `crashed===false`」同样会假通过。
判据必须是**累积的 `render-process-gone` 列表**，并给事件留出到达时间（IPC 异步）。

---

## 5. 修复

内核三处，见补丁文件。核心是把「销毁一张 ClientSharedImage」这件事与
「谁持有它」解耦：

```cpp
// ppb_graphics_3d_impl.cc —— 按引用计数分两路
client_shared_image_->UpdateDestructionSyncToken(destruction_sync_token_);
if (!client_shared_image_->HasOneRef()) {
  client_shared_image_.reset();   // 还有别人持有，交掉自己这份即可
  return;
}
sii_->DestroySharedImage(destruction_sync_token_, std::move(client_shared_image_));
```

```cpp
// pepper_plugin_instance_impl.cc —— 摘图层时松开上一帧
committed_texture_ = viz::TransferableResource();
committed_texture_graphics_3d_ = nullptr;
committed_texture_consumed_sync_token_ = gpu::SyncToken();
```

`pepper_graphics_2d_host.cc` 的四处调用统一走 `DestroyClientSharedImage()`，
语义与上面一致。

---

## 6. 验证

| 项 | 结果 |
| --- | --- |
| `3D页 → about:blank → 3D页`（修复前 100% 崩） | ✅ 不崩，`PercentLoaded=100` |
| 7k7k 皮卡堂 `news.7k7k.com/pkt/` | ✅ 正常出帧（游戏画面完整，见 §7） |
| 4399 游戏页 | ✅ 不崩，无回归 |
| 全量冒烟（`node scripts/test.cjs smoke`） | ✅ 38 文件 / 0 失败 |
| 前台 Flash 套件（`--foreground --only=flash`） | ✅ 4/4 |
| 新增回归用例在**未修复**内核上 | ❌ 按预期失败：`exitCode -2147483645` |
| 新增回归用例在**已修复**内核上 | ✅ 通过 |

新增用例 `tests/smoke/flash.test.cjs`「Flash 页面卸载后重新加载：渲染进程不得崩溃
（引用计数回归）」是双向验证过的：先在旧二进制上确认它会失败，再到新二进制上确认通过，
避免写出一条永远绿的假用例。

---

## 7. 证据

- 修复后 7k7k 页面截图：游戏画面完整渲染（皮卡堂登录场景 + NPC 对话气泡 + 「开始」按钮）；
- 崩溃现场日志：`FATAL ... Check failed: client_shared_image->HasOneRef()`，
  紧随 `[.PPAPIContext] GL_INVALID_OPERATION: glBindFramebuffer`，
  crash key `subresource_url = https://tg.7k7kimg.cn/flash/pkt/wuliao/pkt-0001.swf`。

---

## 8. 遗留

1. **同类写法待复查**：`pepper_video_decoder_host.cc` 也使用
   `DestroySharedImage(sync_token, scoped_refptr)`；本次未改动（视频路径未复现），
   若将来出现视频类崩溃，从这里继续。
2. **验收口径**：以后 Stage3D/Flash 相关验收，至少包含一条「页面卸载后重新加载」
   或「同文档内换插件实例」的动作，否则跑不出图层重建路径。
3. **隐藏模式的覆盖边界**：后台冒烟无法覆盖 3D 合成相关缺陷，这类用例必须前台跑。
