import { shellThemes, windowPalette } from './shell-theme'
import type { ShellTheme } from './shell-theme'

/**
 * Fluent 设计 token → 我们 CSS 变量名的**唯一映射**。
 *
 * 为什么放在 `shared/`：这段映射现在有两个消费者，而且必须给出**完全相同**的结果——
 * 1. 渲染层 `theme.ts`：主题切换时写到 `documentElement` 的行内变量上；
 * 2. 主进程 `internal-pages.ts`：内部页（`bao://newtab`、`bao://settings`）响应时把同一份
 *    变量内联进 HTML，让**第一帧**就有正确配色（渲染层的 `applyShellTheme` 要等脚本执行，
 *    而模块脚本是 defer 的，第一帧已经画完了）。
 *
 * 两个地方各写一份必然漂移（本仓库已经吃过一次：`newtab.html` 的首帧色副本漂成 Fluent 蓝）。
 */
export function shellCssVariables(mode: ShellTheme): Record<string, string> {
  const theme = shellThemes[mode]
  return {
    '--surface-window': windowPalette[mode].color,
    '--surface-toolbar': theme.colorNeutralBackground1,
    '--surface-page': theme.colorNeutralBackground2,
    '--surface-page-hover': theme.colorNeutralBackground2Hover,
    /*
     * 标签栏底色单独给一档，**不跟着窗口底色走**。
     *
     * 2026-12-06 向 Edge 看齐：Edge 的标签栏底是 `#f4f4f4`(244)、标签是纯白 `#ffffff`，
     * 明度差 11 —— 那圈"上方留白"因此读作"标签嵌在灰条里"。我们原来窗口底 =
     * `colorNeutralBackground4`(#f0f0f0, 240)、标签也是白，差 15，观感接近；但把
     * chrome 压紧之后 4px 的留白更窄，需要靠底色把层次撑起来。
     *
     * Fluent 里最接近 244 的是 `colorNeutralBackground3`（light `#f5f5f5` = 245，
     * dark `#141414`）。不再借用 `--surface-window`：那个变量同时被别处当"窗口外框底色"
     * 用，跟着改会连带影响标题栏右侧的窗口按钮区。
     */
    '--surface-tab-strip': theme.colorNeutralBackground3,
    /*
     * 标签栏上的**悬停**面：取标签栏自己那一族（Background3Hover），
     * 不能用通用的 `--surface-hover`（Background1Hover）。
     *
     * 2026-12-06 用户反馈「新建标签页的 + 号，悬浮没有悬浮样式」。根因是数值撞车：
     * `--surface-hover` 浅色是 `#f5f5f5`，而标签栏底 `--surface-tab-strip` 也是 `#f5f5f5`
     * （同为 `colorNeutralBackground3`）—— `+` 悬停时确实画了一层底，但那层底与它身后的
     * 标签栏**完全同色**，用户什么也看不见。深色下两者不同（`#141414` vs `#3d3d3d`），
     * 所以这个缺陷是**浅色独有**的，只看深色截图会漏掉。
     *
     * 同一条原因也压住了另外几处（像素探针实测，见 `docs/reports/2026-12-06-tab-strip-hover.md`）：
     * 标签栏右端那两颗图标按钮（标签搜索那颗 2026-12-07 已移除），以及**未选中标签的悬停态**
     * （`.tab:not(.selected):hover::after` 同样填 `--surface-hover`）。
     *
     * 为什么不改 `--surface-hover` 本身：它同时是工具栏按钮、菜单行、列表行的悬停面，
     * 那些地方都坐在 `--surface-toolbar` / 卡片白底上，`#f5f5f5` 在那里是对比正确的一档。
     * 撞车的只是"落在标签栏上"这一族，所以按底面拆出一个专用 token。
     */
    '--surface-tab-strip-hover': theme.colorNeutralBackground3Hover,
    '--surface-hover': theme.colorNeutralBackground1Hover,
    '--surface-pressed': theme.colorNeutralBackground1Pressed,
    /*
     * 列表行的"选中"底色取 Fluent 的中性选中面，不取品牌色。
     *
     * 品牌色（紫）留给强调元素：radio 圆点、开关、链接、焦点环。整行铺品牌色在深色下
     * 就是一块饱和紫，跟两侧中性灰的卡片不在一个体系里——那正是"配色不跟主题"的来源。
     */
    '--surface-selected': theme.colorNeutralBackground1Selected,
    '--text-primary': theme.colorNeutralForeground1,
    '--text-secondary': theme.colorNeutralForeground3,
    '--text-disabled': theme.colorNeutralForegroundDisabled,
    '--text-error': theme.colorPaletteRedForeground1,
    '--surface-success-solid': theme.colorPaletteGreenBackground3,
    '--text-on-success-solid': theme.colorNeutralForegroundOnBrand,
    '--stroke-divider': theme.colorNeutralStroke2,
    '--stroke-control': theme.colorNeutralStroke1,
    '--stroke-focus-inner': theme.colorStrokeFocus1,
    '--stroke-focus-outer': theme.colorStrokeFocus2,
    '--size-caption': theme.fontSizeBase200,
    '--size-body': theme.fontSizeBase300,
    '--space-xs': theme.spacingHorizontalXS,
    '--space-s': theme.spacingHorizontalS,
    '--space-m': theme.spacingHorizontalM,
    '--radius-control': theme.borderRadiusLarge,
    '--radius-surface': theme.borderRadiusXLarge,
    '--radius-pill': theme.borderRadiusCircular
  }
}

/** 把映射摊成可内联的 CSS 文本（`--x:y;` 一行一个）。 */
export function shellCssText(mode: ShellTheme, selector = ':root'): string {
  const declarations = Object.entries(shellCssVariables(mode))
    .map(([name, value]) => `  ${name}: ${value};`)
    .join('\n')
  return `${selector} {\n  color-scheme: ${mode};\n${declarations}\n}`
}
