<script setup lang="ts">
import { t, uiLocale } from './locale'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { HistoryEntry } from '../shared/history'
import ShellIcon from './ShellIcon.vue'
import ToolbarPinButton from './ToolbarPinButton.vue'
import './overlay-panel.css'

const props = withDefaults(defineProps<{ mode?: 'flyout' | 'page'; paused?: boolean; confirmOnOpen?: boolean }>(), { mode: 'flyout' })
const root = ref<HTMLElement>()
const clearDialog = ref<HTMLDialogElement>()
const clearing = ref(false)
const openingPage = ref(false)
const query = ref('')
const entries = ref<HistoryEntry[]>([])
const storage = ref<'ready' | 'unavailable'>('ready')
const loading = ref(false)
const status = ref('')
const reachedBeginning = ref(true)
const nextBefore = ref<number>()
const nextBeforeId = ref<number>()
let timer = 0
let loadVersion = 0
let resize: ResizeObserver | undefined
let detach: (() => void) | undefined

interface Group { key: string; label: string; entries: HistoryEntry[] }
const groups = computed<Group[]>(() => {
  const result: Group[] = []
  for (const entry of entries.value) {
    const date = new Date(entry.lastVisitedAt)
    const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
    let group = result.at(-1)
    if (!group || group.key !== key) {
      const today = new Date()
      const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
      const day = new Date(date.getFullYear(), date.getMonth(), date.getDate())
      const prefix = day.getTime() === new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
        ? t('今天')
        : day.getTime() === yesterday.getTime() ? t('昨天') : ''
      const dateText = new Intl.DateTimeFormat(uiLocale.value, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }).format(date)
      group = { key, label: prefix ? `${prefix} - ${dateText}` : dateText, entries: [] }
      result.push(group)
    }
    group.entries.push(entry)
  }
  return result
})

function timeOf(timestamp: number): string {
  return new Intl.DateTimeFormat(uiLocale.value, { hour: '2-digit', minute: '2-digit', hour12: false }).format(timestamp)
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, '') }
  catch { return url }
}

function mergeEntries(current: HistoryEntry[], incoming: HistoryEntry[]): HistoryEntry[] {
  const merged = [...current]
  const byKey = new Map<string, HistoryEntry>(merged.map((entry) => {
    const day = new Date(entry.lastVisitedAt)
    return [`${day.getFullYear()}-${day.getMonth()}-${day.getDate()}\n${entry.url}`, entry] as const
  }))
  for (const incomingEntry of incoming) {
    const day = new Date(incomingEntry.lastVisitedAt)
    const key = `${day.getFullYear()}-${day.getMonth()}-${day.getDate()}\n${incomingEntry.url}`
    const existing = byKey.get(key)
    if (!existing) {
      merged.push(incomingEntry)
      byKey.set(key, incomingEntry)
      continue
    }
    const visits = new Map(existing.visitIds.map((id, index) => [id, existing.timestamps[index]]))
    incomingEntry.visitIds.forEach((id, index) => visits.set(id, incomingEntry.timestamps[index]))
    const ordered = [...visits.entries()].sort((left, right) => (right[1] ?? 0) - (left[1] ?? 0))
    existing.visitIds = ordered.map(([id]) => id)
    existing.timestamps = ordered.map(([, timestamp]) => timestamp)
  }
  return merged
}

async function load(reset = true): Promise<void> {
  if (loading.value) return
  const version = ++loadVersion
  const search = query.value
  loading.value = true
  const result = await window.baoHistory.query({
    search,
    limit: 200,
    ...(!reset && nextBefore.value !== undefined
      ? { before: nextBefore.value, beforeId: nextBeforeId.value }
      : {})
  })
  if (version !== loadVersion || search !== query.value) return
  entries.value = reset ? result.entries : mergeEntries(entries.value, result.entries)
  storage.value = result.storage
  reachedBeginning.value = result.reachedBeginning
  nextBefore.value = result.nextBefore
  nextBeforeId.value = result.nextBeforeId
  loading.value = false
  void nextTick(measure)
}

function loadMore(): void {
  if (props.mode === 'page' && !loading.value && !reachedBeginning.value) void load(false)
}

function measure(): void {
  // 与快捷设置共用一个常驻文档；v-show 隐藏时 ResizeObserver 仍可能回调，不能用 0 高度
  // 把当前设置飞窗压到 220px。
  if (props.mode !== 'flyout' || !root.value || root.value.getClientRects().length === 0) return
  const height = Math.min(660, Math.max(220, root.value.scrollHeight + 2))
  void window.baoOverlay.resizeQuick(height, 'history')
}

async function open(entry: HistoryEntry): Promise<void> {
  if (await window.baoHistory.open(entry.id) && props.mode === 'flyout') {
    await window.baoOverlay.closeQuick(false)
  }
}

async function remove(entry: HistoryEntry): Promise<void> {
  try {
    // Vue 的响应式数组不能直接通过 preload 转交 IPC。逐项复制出普通数字数组。
    if (await window.baoHistory.remove([...entry.visitIds])) {
      entries.value = entries.value.filter((item) => item.id !== entry.id)
      status.value = ''
      return
    }
  } catch {
    status.value = t('没有删除成功')
    return
  }
  status.value = t('没有删除成功')
}

function requestClear(): void {
  if (props.mode === 'flyout') {
    void openPage(true)
    return
  }
  // 即使当前搜索没有结果，清除操作仍然针对全部历史。
  if (!clearDialog.value?.open) clearDialog.value?.showModal()
}

function cancelClear(): void {
  if (!clearing.value) clearDialog.value?.close()
}

async function confirmClear(): Promise<void> {
  if (clearing.value || !clearDialog.value?.open) return
  clearing.value = true
  try {
    if (!await window.baoHistory.clear()) {
      status.value = t('历史记录存储不可用')
      return
    }
    status.value = ''
    // 作废清除前发出的查询，防止迟到的旧结果覆盖清除后的列表。
    window.clearTimeout(timer)
    loading.value = false
    await load(true)
  } catch {
    status.value = t('清除历史记录失败')
  } finally {
    clearing.value = false
    clearDialog.value?.close()
  }
}

async function openPage(confirmClear = false): Promise<void> {
  if (openingPage.value) return
  openingPage.value = true
  try {
    if (await window.baoHistory.openPage(confirmClear)) {
      await window.baoOverlay.closeQuick(false)
      return
    }
    status.value = t('无法打开历史记录页')
  } catch {
    status.value = t('无法打开历史记录页')
  } finally {
    openingPage.value = false
  }
}

watch(query, () => {
  window.clearTimeout(timer)
  loadVersion += 1
  loading.value = false
  timer = window.setTimeout(() => { void load(true) }, 160)
})

onMounted(() => {
  /**
   * **按需查询**（2026-12-05 审计 P2）：飞窗里的各页用 `v-show` 常驻挂载，宿主预热
   * （`overlay.prewarm=always`）会在窗口还没显示、用户没点任何东西时就把这些组件挂出来。
   * 旧实现在 `onMounted` 里无条件 `load()`，于是"预热一次"就等于"提前查一遍历史库"——
   * 带上图标物化时这是一笔白付的开销，而且没有任何画面收益（列表还不可见）。
   *
   * 现在只在这一页真的被打开时才查：`paused` 由宿主按 `active && view === 'history'` 给。
   * 完整页（`mode === 'page'`）没有这个维度，照旧立即加载。
   */
  if (props.mode === 'page' || !props.paused) void load(true)
  if (props.mode === 'page' && props.confirmOnOpen) requestClear()
  if (props.mode === 'flyout') {
    detach = window.baoOverlay.subscribe((event) => {
      if (event.type === 'quick-opened' && event.view === 'history') void load(true)
    })
    resize = new ResizeObserver(measure)
    if (root.value) resize.observe(root.value)
  }
})

/** 从隐藏变为可见时补一次查询（预热/上一次打开留下的空列表都要在这里补上）。 */
watch(() => props.paused, (paused) => {
  if (paused) clearDialog.value?.close()
  if (!paused && entries.value.length === 0 && !loading.value) void load(true)
})

onBeforeUnmount(() => {
  window.clearTimeout(timer)
  resize?.disconnect()
  detach?.()
})
</script>

<template>
  <div :class="mode === 'flyout' ? 'quick-frame history-frame' : 'history-page-frame'">
  <section ref="root" class="history" :class="[mode === 'flyout' ? 'quick overlay-card overlay-menu' : '', `history--${mode}`]" :aria-label="t('历史记录')">
    <header class="history-head">
      <h1 :class="{ 'overlay-title': mode === 'flyout' }">{{ t('历史记录') }}</h1>
      <div class="history-actions">
        <button type="button" class="overlay-icon-button" :title="t('清除全部历史记录')" :aria-label="t('清除全部历史记录')" :disabled="openingPage" @click="requestClear"><ShellIcon name="trash" /></button>
        <button v-if="mode === 'flyout'" type="button" class="overlay-icon-button" :title="t('打开完整历史记录')" :aria-label="t('打开完整历史记录')" :disabled="openingPage" @click="openPage()"><ShellIcon name="open-page" /></button>
        <ToolbarPinButton v-if="mode === 'flyout'" view="history" @failure="status = $event" />
      </div>
    </header>
    <label class="history-search">
      <ShellIcon name="search" />
      <input v-model="query" type="search" :placeholder="t('搜索历史记录')" :aria-label="t('搜索历史记录')">
    </label>
    <p v-if="storage === 'unavailable'" class="history-empty">{{ t('历史记录存储不可用') }}</p>
    <p v-else-if="!loading && entries.length === 0" class="history-empty">{{ query ? t('没有匹配的历史记录') : t('还没有历史记录') }}</p>
    <div v-else class="history-list">
      <section v-for="group in groups" :key="group.key" class="history-group">
        <h2 :class="{ 'overlay-label': mode === 'flyout' }">{{ group.label }}</h2>
        <article v-for="entry in group.entries" :key="`${group.key}:${entry.id}`" class="history-row">
          <button class="history-open" type="button" :title="entry.url" @click="open(entry)">
            <span class="site-mark" :class="{ fallback: !entry.favicon }">
              <img v-if="entry.favicon" :src="entry.favicon" alt="" aria-hidden="true">
              <ShellIcon v-else name="page" />
            </span>
            <span class="history-copy"><strong>{{ entry.title || entry.url }}</strong><small class="overlay-meta">{{ hostOf(entry.url) }}</small></span>
            <time class="overlay-meta">{{ timeOf(entry.lastVisitedAt) }}</time>
          </button>
          <button class="history-remove" type="button" :aria-label="t('从历史记录中删除')" @click="remove(entry)">
            <span class="close-glyph" aria-hidden="true"></span>
          </button>
        </article>
      </section>
      <footer v-if="mode === 'page' && !reachedBeginning" class="history-more">
        <button type="button" :disabled="loading" @click="loadMore">{{ loading ? t('正在加载…') : t('加载更多') }}</button>
      </footer>
    </div>
    <p v-if="status" class="history-status" role="status">{{ status }}</p>
  </section>
  <dialog ref="clearDialog" class="history-confirm overlay-card" role="alertdialog"
    aria-labelledby="history-confirm-title" aria-describedby="history-confirm-detail" @cancel.prevent="cancelClear">
    <h2 id="history-confirm-title">{{ t('清除全部历史记录？') }}</h2>
    <p id="history-confirm-detail">{{ t('将删除本机保存的所有浏览历史，包括当前搜索结果以外的记录。') }}</p>
    <div class="history-confirm-actions">
      <button type="button" class="overlay-button" autofocus :disabled="clearing" @click="cancelClear">{{ t('取消') }}</button>
      <button type="button" class="overlay-button danger" :disabled="clearing" @click="confirmClear">{{ t('清除') }}</button>
    </div>
  </dialog>
  </div>
</template>

<style scoped>
.history { color: var(--text-primary); box-sizing: border-box; }
.history-frame {
  box-sizing: border-box;
  width: 100%;
  height: 100vh;
  padding: 0 var(--overlay-gutter-x, 6px) var(--overlay-gutter-bottom, 10px);
  display: flex;
  align-items: flex-start;
}
.history--flyout { width: 100%; max-height: 100%; overflow: hidden; display: flex; flex-direction: column; }
.history-page-frame { min-height: 100vh; padding: 30px 40px 64px; background: var(--surface-page); }
.history--page { width: min(860px, 100%); margin: 0 auto; font: var(--size-body, 14px)/1.4 var(--shell-font); }
.history-head { min-height: 56px; padding: 0 20px; display: flex; align-items: center; justify-content: space-between; }
.history--flyout .history-head { min-height: 32px; padding: 0 4px 0 0; }
.history--page .history-head { padding: 0 2px 12px; }
.history--page h1 { margin: 0; font-size: 28px; font-weight: 650; letter-spacing: -.02em; }
.history-actions { display: flex; gap: 6px; }
.history-remove {
  display: grid;
  place-items: center;
  flex: none;
  align-self: center;
  width: var(--close-button-size);
  height: var(--close-button-size);
  margin-inline-end: 4px;
  padding: 0;
  border: 0;
  border-radius: var(--button-radius);
  background: transparent;
  color: var(--text-secondary);
  cursor: default;
}
.history-row .history-remove:focus-visible {
  outline: 2px solid var(--stroke-focus-ring);
  outline-offset: 1px;
  background: transparent;
}
.history-row .history-remove:hover {
  color: var(--text-primary);
  background: var(--surface-pressed);
}
.history-search { margin: 0 8px 8px; height: 34px; padding: 0 10px; border: 1px solid var(--stroke-control); border-radius: 7px; display: flex; align-items: center; gap: 8px; background: var(--surface-input); }
.history-search:focus-within { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
.history--page .history-search { width: min(620px, 100%); height: 40px; margin: 0 0 18px; border-radius: var(--radius-pill); background: var(--surface-toolbar); }
.history-search :deep(.shell-icon) { width: 16px; height: 16px; color: var(--text-secondary); }
.history-search input { flex: 1; border: 0; outline: 0; background: transparent; color: inherit; font: inherit; }
.history-list { flex: 1; overflow-y: auto; overflow-x: hidden; min-height: 120px; max-height: 450px; padding: 0 4px 6px; }
.history--page .history-list { max-height: none; overflow: visible; padding: 8px 12px 18px; border: 1px solid var(--stroke-divider); border-radius: 12px; background: var(--surface-toolbar); box-shadow: 0 1px 2px rgb(0 0 0 / 5%); }
.history-group h2 { margin: 12px 8px 6px; font-size: 12px; color: var(--text-secondary); font-weight: 600; }
.history--page .history-group h2 { margin: 16px 10px 8px; font-size: 13px; color: var(--text-primary); }
.history-row { display: flex; min-height: 48px; border-radius: 7px; }
.history--page .history-row { min-height: 56px; }
.history-row:hover { background: var(--surface-hover); }
.history-open { min-width: 0; flex: 1; border: 0; background: transparent; color: inherit; display: flex; align-items: center; gap: 9px; padding: 5px 4px 5px 8px; cursor: pointer; text-align: left; }
.site-mark { width: 24px; height: 24px; flex: none; display: grid; place-items: center; }
.site-mark.fallback { border-radius: 6px; background: var(--surface-muted); color: var(--text-secondary); }
.site-mark img, .site-mark :deep(.shell-icon) { width: 16px; height: 16px; object-fit: contain; }
.history-copy { min-width: 0; flex: 1; display: grid; gap: 2px; }
.history-copy strong, .history-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.history-copy strong { font-weight: 500; }
.history--flyout .history-copy strong { font-weight: 400; }
.history-copy small { color: var(--text-secondary); font-size: 11px; }
.history--page .history-copy strong { font-size: 14px; }
.history--page .history-copy small { font-size: 12px; }
time { color: var(--text-secondary); font-size: 11px; margin-left: 8px; }
.history-more { display: flex; justify-content: center; padding: 16px 8px 4px; }
.history-more button { min-width: 112px; min-height: 34px; padding: 6px 16px; border: 1px solid var(--stroke-control); border-radius: 8px; background: var(--surface-page); color: inherit; cursor: pointer; }
.history-more button:hover:not(:disabled) { background: var(--surface-hover); }
.history-more button:disabled { opacity: .6; cursor: default; }
.history-empty { margin: 48px 20px; text-align: center; color: var(--text-secondary); }
.history-status { margin: 0 20px 12px; color: var(--text-error); font-size: 13px; }
.history-confirm {
  width: min(380px, calc(100% - 28px));
  max-height: calc(100% - 20px);
  margin: auto;
  padding: 16px;
}
.history-confirm::backdrop { background: rgb(0 0 0 / 28%); }
.history-confirm h2 { margin: 0; font-size: 14px; font-weight: 600; }
.history-confirm p { margin: 8px 0 16px; color: var(--text-secondary); font-size: 13px; }
.history-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }
.history-confirm-actions button:focus-visible { outline: 2px solid var(--stroke-focus-ring); outline-offset: 2px; }
@media (max-width: 680px) { .history-page-frame { padding: 20px 16px 48px; } }
</style>
