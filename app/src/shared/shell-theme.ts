import { webDarkTheme, webLightTheme } from '@fluentui/tokens'

export const shellThemes = { light: webLightTheme, dark: webDarkTheme } as const

export type ShellTheme = keyof typeof shellThemes

/**
 * 窗口**原生控件区**（`titleBarOverlay`）的配色：右上角最小化 / 最大化 / 关闭那三颗按钮
 * 背后的那一条。
 *
 * 2026-12-06：改成与标签栏**同一个 token**（`colorNeutralBackground3`）。
 *
 * 原来是 `colorNeutralBackground4`（light `#f0f0f0` = 240），而标签栏用的是
 * `--surface-tab-strip` = `colorNeutralBackground3`（245）。两个色差 5 在浅色下肉眼可见，
 * 表现为"右上角那块跟标签栏那条不是一家"。用户反馈原话："右上角的三个按钮也和整个
 * 标签页那一条格格不入"。
 *
 * 为什么不反过来把标签栏调暗到 240：Edge 实测标签栏是 244/245，调暗会偏离目标值；
 * 而且 `titleBarOverlay` 是**原生命中**（Electron 画在窗口右上角），只能给它一个纯色，
 * 没法做渐变或跟随外壳的其它变量 —— 所以让它来对齐标签栏，而不是反过来。
 */
export const windowPalette = {
  light: {
    color: webLightTheme.colorNeutralBackground3,
    symbolColor: webLightTheme.colorNeutralForeground1
  },
  dark: {
    /*
     * 深色下标签栏用的是 `colorNeutralBackground3`(dark `#141414`)，但窗口按钮区若用同一个
     * 值会黑成一片、按钮几乎看不见。深色取 `colorNeutralBackground6`(#333333)：比标签栏亮、
     * 与 Win11 深色标题栏的原生观感一致，也不会跟标签栏差出层次断层。
     */
    color: webDarkTheme.colorNeutralBackground6,
    symbolColor: webDarkTheme.colorNeutralForeground1
  }
} as const
