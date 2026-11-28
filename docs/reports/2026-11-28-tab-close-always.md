# 标签关闭按钮改成常驻

2026-11-28 · 反馈落地记录。

反馈：「标签页非活跃标签的 X 关闭按钮被隐藏了，改成常驻。」

---

## 1. 结论

关闭按钮的显隐只有一处来源：`app/src/renderer/App.vue` 里 `.close-tab` 的
`opacity: 0` + 三条 `:hover / .selected / :focus-within` 淡入规则。**× 一直在 DOM 里、
一直在布局里占着 22px**，藏的只是不透明度。所以这次改动不碰结构、不碰命中判定、
不碰 `close` IPC：

| 位置 | 改动 |
| --- | --- |
| `app/src/renderer/App.vue#L1752`–`#L1753` | `.close-tab` 去掉 `opacity: 0`，只留 `width/height` |
| `app/src/renderer/App.vue#L1767`（原） | 删掉 `.tab:hover .close-tab` / `.tab.selected .close-tab` / `.tab:focus-within .close-tab { opacity: 1 }` 与 `forced-colors` 那条覆盖——没有初始 0，也就不需要任何"亮回来"的规则 |
| `app/src/renderer/App.vue#L1768` | 保留 `.tab:not(.selected) .close-tab:hover`（悬停到 × 上的底色/文字色），它管的是**按下去之前**的反馈，不是显隐 |

## 2. 为什么只改 CSS 就够

- **布局不变**：`opacity` 不塌陷盒子。改前非活跃标签的 × 同样参与布局，标题的可用宽度
  和标签宽度都没变，改后不会出现「标题被 × 挤短」的回归。三个标签的实测宽度前后都是
  `--tab-width`，× 实测 `22 × 22`、`display: grid`（见 §4 的取值输出）。
- **命中不变**：`startTabDrag()` / `selectTab()` 早就把 `.close-tab` 从拖动与选中的
  目标里排除（`App.vue#L836`、`#L1186`），点 × 仍然只关闭标签。
- **固定标签不受影响**：模板是 `v-if="!tab.pinned"`（`App.vue#L1363`），固定标签本来就没有 ×，
  行为与架构 §3「标签操作」一致，`tab-ops.test.cjs` 里那条「固定标签不应有关闭按钮」照旧通过。

## 3. 冒烟用例跟着改口径

`app/tests/smoke/tabs.test.cjs#L49`–`#L54` 原来断言「未选中且未悬停时 `opacity === '0'`，
悬停后 `'1'`」，现在断言两种情况都是 `'1'`——这条用例守的正是本次行为，不能留着旧的期望值。
用例名保持「标签排序、关闭按钮可见性与鼠标手势」。

`app/README.md` 的标签栏交互一行同步改成「关闭按钮常驻（不再只在悬停/选中时出现，2026-11-28）」。

## 4. 验证

环境：真实自编译运行时 `app/.runtime/win-x64/electron.exe`，独立 `--user-data-dir` 临时 profile，
2026-11-28。

**取值**（三个标签，中间那个是活跃标签）：

```json
[
  { "title": "新标签页", "selected": false, "close": { "opacity": "1", "display": "grid", "width": "22px" } },
  { "title": "新标签页", "selected": true,  "close": { "opacity": "1", "display": "grid", "width": "22px" } },
  { "title": "新标签页", "selected": false, "close": { "opacity": "1", "display": "grid", "width": "22px" } }
]
```

**截图**：[`docs/evidence/screenshots/2026-11-28-tab-close-always.png`](../evidence/screenshots/2026-11-28-tab-close-always.png)
（左中右三个标签，活跃的是中间那个；三个 × 都画出来了。）

**用例**：

| 套件 | 结果 |
| --- | --- |
| `tests/smoke/tabs.test.cjs`（含拖拽、tearoff、排序、快捷键） | 5/5 通过 |
| `tests/smoke/tab-ops.test.cjs`（复制/固定/静音/拖出判定） | 1/1 通过 |

## 5. 刻意没动的地方

- **收藏夹树的行删除**（`BookmarksPanel.vue#L347`）仍按需淡入。这次反馈说的是标签，收藏夹行是
  另一类列表（每行都有删除按钮等于整页都是 ×），要改另开一条。注释里的「与标签关闭按钮同一手法」
  已改成不再引用标签。
- **`docs/kickoff/m1-browser-slice.md`** 里「关闭按钮可见性」是当时的里程碑口径，属于历史文档，
  不改写。
