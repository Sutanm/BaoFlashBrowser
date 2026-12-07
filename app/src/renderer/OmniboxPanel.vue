<script setup lang="ts">
import { t } from './locale'
import { computed } from 'vue'
import ShellIcon from './ShellIcon.vue'
import { displayHost, omniboxScopeLabels } from '../shared/omnibox'
import type { OmniboxScope } from '../shared/omnibox'
import type { OmniboxViewState } from '../shared/overlay'
import './overlay-panel.css'

/**
 * 地址栏下拉（Chromium/Edge 的 omnibox popup）。
 *
 * 这个组件**没有输入框**，也不处理键盘：输入焦点留在外壳的地址栏里（见 `App.vue` 的
 * `openOmnibox()`），否则用户打的字会丢。它只做三件事——画候选、回报"点了什么"、
 * 回报"删了哪一条"。
 *
 * 高度不自己量：行数是已知的，外壳按同一套常量算好视图高度下发（`addressDropdownBounds`）。
 * 这与其它飞窗"渲染层量 scrollHeight 再 resize"的路径不同，是有意的：下拉每次按键都可能
 * 变高变矮，走"测量 → resize → 再测量"会变成一条每键一次的正反馈回路。
 */
const props = defineProps<{ state: OmniboxViewState }>()

/** 底栏三颗 chip；`all` 不画——再点一次当前那档就是回到"不过滤"。 */
const scopes: Array<Exclude<OmniboxScope, 'all'>> = ['history', 'bookmarks', 'tabs']

const scopeIcons = { history: 'history', bookmarks: 'star', tabs: 'page' } as const

/** 确认态由外壳持有（见 `OmniboxViewState.confirmingClear`）：面板只负责画与回报点击。 */
const confirmingClear = computed(() => props.state.confirmingClear)

const hasDeletable = computed(() => props.state.items.some((item) => item.deletable))

function pick(index: number): void {
  void window.baoOverlay.pickOmnibox(index)
}

function choose(scope: Exclude<OmniboxScope, 'all'>): void {
  // 点已选中的那颗 = 取消筛选（Edge 的底栏也是这个手感）。
  void window.baoOverlay.chooseOmniboxScope(props.state.scope === scope ? 'all' : scope)
}

/** 删掉某一条的来源数据（只有历史行给这个按钮，见 `OmniboxSuggestion.deletable`）。 */
function forget(index: number): void {
  void window.baoOverlay.forgetOmnibox(index)
}

/** 「清除搜索记录」：外壳推进确认态（第一次进入确认，第二次才真的清）。 */
function requestClear(): void {
  void window.baoOverlay.requestOmniboxClear()
}

function cancelClear(): void {
  void window.baoOverlay.cancelOmniboxClear()
}

/**
 * 来源图标是**兜底**，不是主角：有 favicon 就画 favicon（Chromium 的规则是
 * "已收藏 → 星标，否则可用时用 favicon"，见 `omnibox_util.mm`）；
 * 只有抓不到图标时才退回来源的形状，让用户至少能看出这一行是从哪来的。
 */
function iconOf(source: OmniboxViewState['items'][number]['source']): 'history' | 'star' | 'page' {
  if (source === 'history') return 'history'
  if (source === 'bookmark') return 'star'
  return 'page'
}

/**
 * 行的第二行：**网址**，不是只有域名。
 *
 * 本地/内网地址（`127.0.0.1:13368`）在同一个站点下有多个页面时，只写域名会让三行看起来
 * 一模一样——用户没法判断该点哪一条。Edge 的下拉也是整条网址（过长由 CSS 省略）。
 */
function lineOf(item: OmniboxViewState['items'][number]): string {
  const host = displayHost(item.url)
  const rest = item.url.slice(item.url.indexOf(host) + host.length)
  return host + rest
}
</script>

<template>
  <div class="omnibox-frame">
    <section class="overlay-card overlay-menu quick omnibox-card" role="dialog" :aria-label="t('地址栏建议')">
      <ul class="omnibox-list" role="listbox" :aria-label="t('地址栏建议')">
        <li v-for="(item, index) in state.items" :key="item.url" role="option" :aria-selected="index === state.selected">
          <div class="omnibox-line" :class="{ selected: index === state.selected }">
            <button
              type="button"
              class="omnibox-row"
              :tabindex="index === state.selected ? 0 : -1"
              @click="pick(index)"
            >
              <span class="omnibox-icon" aria-hidden="true">
                <img v-if="item.favicon" :src="item.favicon" alt="">
                <ShellIcon v-else :name="iconOf(item.source)" />
              </span>
              <span class="omnibox-text">
                <span class="omnibox-title">{{ item.title }}</span>
                <span class="omnibox-url">{{ lineOf(item) }}</span>
              </span>
              <!-- 已经开在某个标签里：回车/点击是切过去，不是再开一个（Chromium 的 "switch to tab"）。 -->
              <span v-if="item.tabId !== undefined" class="omnibox-switch">{{ t('切换') }}</span>
            </button>
            <!--
              逐条删除：Chromium 里是"悬停出 ✕ + Shift+Delete"，且**只给可删的行**
              （书签行不给：那颗 ✕ 不该顺手删掉用户真正想留的东西）。
              常驻 ✕ 会挤掉行尾的「切换」，所以这里同样只在悬停/选中时出现。
            -->
            <button
              v-if="item.deletable"
              type="button"
              class="omnibox-forget"
              tabindex="-1"
              :aria-label="t('从历史记录中删除：{0}', item.title)"
              :title="t('从历史记录中删除')"
              @click.stop="forget(index)"
            ><span class="omnibox-forget-glyph" aria-hidden="true"></span></button>
          </div>
        </li>
      </ul>
      <p v-if="!state.items.length" class="overlay-empty omnibox-empty">{{ t('没有匹配的记录') }}</p>
      <div class="overlay-divider"></div>
      <div class="omnibox-scope" role="group" :aria-label="t('筛选搜索:')">
        <span class="omnibox-scope-label">{{ t('筛选搜索:') }}</span>
        <button
          v-for="scope in scopes"
          :key="scope"
          type="button"
          class="omnibox-chip"
          :aria-pressed="state.scope === scope"
          @click="choose(scope)"
        >
          <ShellIcon :name="scopeIcons[scope]" />
          <span>{{ t(omniboxScopeLabels[scope]) }}</span>
        </button>
        <!--
          「清除搜索记录」：确认态就用同一颗按钮换文案（不再弹一个对话框——下拉本身是浮层，
          再叠一层对话框既重又会抢走地址栏的焦点）。第二行小字说明清的是什么。
        -->
        <button
          type="button"
          class="omnibox-chip omnibox-clear"
          :class="{ confirming: confirmingClear }"
          :disabled="!hasDeletable && !confirmingClear"
          :aria-label="confirmingClear ? t('确认清除搜索记录') : t('清除搜索记录')"
          @click="requestClear"
        >
          <ShellIcon name="trash" />
          <span>{{ confirmingClear ? t('确认清除？') : t('清除搜索记录') }}</span>
        </button>
        <button
          v-if="confirmingClear"
          type="button"
          class="omnibox-chip omnibox-cancel"
          :aria-label="t('取消')"
          @click="cancelClear"
        ><span>{{ t('取消') }}</span></button>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* 视图 = 卡片 + 一圈透明投影边距（与其它飞窗同一套，见 `overlay-geometry.ts`）。 */
.omnibox-frame { box-sizing: border-box; height: 100vh; padding: 0 var(--overlay-gutter-x) var(--overlay-gutter-bottom); }
.omnibox-card { display: flex; flex-direction: column; padding: 4px; }

.omnibox-list { flex: 1 1 auto; min-height: 0; margin: 0; padding: 0; list-style: none; overflow-y: auto; }
/*
 * 行高 40：`App.vue` 的 `OMNIBOX_ROW_HEIGHT` 必须与它一致——视图高度是外壳按行数算的，
 * 这里偷偷改高会变成"最后一行被裁掉"或"底部空一块"。
 */
.omnibox-line { position: relative; display: flex; align-items: center; height: 40px; border-radius: var(--radius-control); }
.omnibox-line:hover,
.omnibox-line.selected { background: var(--surface-hover); }
.omnibox-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
  height: 40px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: inherit;
  text-align: start;
  cursor: pointer;
}
.omnibox-icon { display: grid; place-items: center; flex: none; width: 16px; height: 16px; color: var(--text-secondary); }
.omnibox-icon img { width: 16px; height: 16px; }
.omnibox-icon :deep(.shell-icon) { width: 16px; height: 16px; }
.omnibox-text { display: grid; min-width: 0; line-height: 1.25; }
.omnibox-text > * { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.omnibox-title { font-size: 13px; }
.omnibox-url { font-size: 11px; color: var(--text-secondary); }
.omnibox-switch { flex: none; margin-inline-start: auto; padding: 0 6px; font-size: 11px; color: var(--text-secondary); }

/* 逐条删除：只在悬停/选中时露面（Chromium 的 `SetVisible` 语义），常驻会挤掉「切换」。 */
.omnibox-forget {
  display: grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 24px;
  margin-inline-end: 6px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-secondary);
  opacity: 0;
  cursor: pointer;
}
.omnibox-line:hover .omnibox-forget,
.omnibox-line.selected .omnibox-forget,
.omnibox-forget:focus-visible { opacity: 1; }
.omnibox-forget:hover { background: var(--surface-pressed); color: var(--text-primary); }
.omnibox-forget-glyph { position: relative; width: 10px; height: 10px; }
.omnibox-forget-glyph::before,
.omnibox-forget-glyph::after {
  position: absolute;
  inset: 4px -1px auto;
  height: 1.5px;
  background: currentColor;
  content: "";
}
.omnibox-forget-glyph::before { transform: rotate(45deg); }
.omnibox-forget-glyph::after { transform: rotate(-45deg); }

/* 空态与"一行候选"同高：否则视图高度会跟着有没有候选跳一下。 */
.omnibox-empty { display: grid; place-items: center; height: 34px; margin: 0; }

.omnibox-scope { display: flex; align-items: center; gap: 6px; height: 34px; padding: 0 8px; }
.omnibox-scope-label { flex: none; font-size: 11px; color: var(--text-secondary); }
.omnibox-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}
.omnibox-chip:hover:not(:disabled) { background: var(--surface-hover); color: var(--text-primary); }
.omnibox-chip[aria-pressed='true'] {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent-strong);
}
.omnibox-chip:disabled { cursor: default; opacity: .5; }
.omnibox-chip :deep(.shell-icon) { width: 14px; height: 14px; }

/* 「清除搜索记录」推到右边：它是破坏性动作，不该夹在筛选 chip 里被顺手点到。 */
.omnibox-clear { margin-inline-start: auto; }
.omnibox-clear.confirming { color: var(--error, #c42b1c); }
.omnibox-cancel { flex: none; }
</style>
