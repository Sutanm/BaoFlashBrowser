<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { HistoryEntry } from '../shared/history'
import ShellIcon from './ShellIcon.vue'
import './overlay-panel.css'

const props = withDefaults(defineProps<{ mode?: 'flyout' | 'page'; paused?: boolean }>(), { mode: 'flyout' })
const root = ref<HTMLElement>()
const query = ref('')
const entries = ref<HistoryEntry[]>([])
const storage = ref<'ready' | 'unavailable'>('ready')
const loading = ref(false)
const status = ref('')
let timer = 0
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
        ? '今天'
        : day.getTime() === yesterday.getTime() ? '昨天' : ''
      const dateText = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }).format(date)
      group = { key, label: prefix ? `${prefix} - ${dateText}` : dateText, entries: [] }
      result.push(group)
    }
    group.entries.push(entry)
  }
  return result
})

function timeOf(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(timestamp)
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, '') }
  catch { return url }
}

async function load(): Promise<void> {
  loading.value = true
  const result = await window.baoHistory.query({ search: query.value, limit: props.mode === 'flyout' ? 200 : 500 })
  entries.value = result.entries
  storage.value = result.storage
  loading.value = false
  void nextTick(measure)
}

function measure(): void {
  if (props.mode !== 'flyout' || !root.value) return
  const height = Math.min(660, Math.max(220, root.value.scrollHeight + 2))
  void window.baoOverlay.resizeQuick(height)
}

async function open(entry: HistoryEntry): Promise<void> {
  if (await window.baoHistory.open(entry.id) && props.mode === 'flyout') {
    await window.baoOverlay.closeQuick(false)
  }
}

async function remove(entry: HistoryEntry): Promise<void> {
  if (!await window.baoHistory.remove(entry.visitIds)) {
    status.value = '没有删除成功'
    return
  }
  await load()
}

async function clearAll(): Promise<void> {
  if (entries.value.length && !window.confirm('要清除全部浏览历史记录吗？')) return
  if (!await window.baoHistory.clear()) {
    status.value = '历史记录存储不可用'
    return
  }
  status.value = ''
  await load()
}

async function openPage(): Promise<void> {
  await window.baoHistory.openPage()
  await window.baoOverlay.closeQuick(false)
}

watch(query, () => {
  window.clearTimeout(timer)
  timer = window.setTimeout(() => { void load() }, 160)
})

onMounted(() => {
  void load()
  if (props.mode === 'flyout') {
    detach = window.baoOverlay.subscribe((event) => {
      if (event.type === 'quick-opened' && event.view === 'history') void load()
    })
    resize = new ResizeObserver(measure)
    if (root.value) resize.observe(root.value)
  }
})

onBeforeUnmount(() => {
  window.clearTimeout(timer)
  resize?.disconnect()
  detach?.()
})
</script>

<template>
  <div :class="mode === 'flyout' ? 'quick-frame history-frame' : 'history-page-frame'">
  <section ref="root" class="history" :class="[mode === 'flyout' ? 'quick overlay-card' : '', `history--${mode}`]" aria-label="历史记录">
    <header class="history-head">
      <h1>历史记录</h1>
      <div class="history-actions">
        <button type="button" title="清除浏览数据" aria-label="清除浏览数据" @click="clearAll"><ShellIcon name="trash" /></button>
        <button v-if="mode === 'flyout'" type="button" title="打开完整历史记录" aria-label="打开完整历史记录" @click="openPage"><ShellIcon name="more" /></button>
      </div>
    </header>
    <label class="history-search">
      <ShellIcon name="search" />
      <input v-model="query" type="search" placeholder="搜索历史记录" aria-label="搜索历史记录">
    </label>
    <nav v-if="mode === 'flyout'" class="history-tabs" aria-label="历史记录类别">
      <span class="active">全部</span><span>最近关闭</span><span>来自其他设备的标签页</span>
    </nav>
    <p v-if="storage === 'unavailable'" class="history-empty">历史记录存储不可用</p>
    <p v-else-if="!loading && entries.length === 0" class="history-empty">{{ query ? '没有匹配的历史记录' : '还没有历史记录' }}</p>
    <div v-else class="history-list">
      <section v-for="group in groups" :key="group.key" class="history-group">
        <h2>{{ group.label }}</h2>
        <article v-for="entry in group.entries" :key="`${group.key}:${entry.id}`" class="history-row">
          <button class="history-open" type="button" :title="entry.url" @click="open(entry)">
            <span class="site-mark">{{ hostOf(entry.url).slice(0, 1).toUpperCase() || '•' }}</span>
            <span class="history-copy"><strong>{{ entry.title || entry.url }}</strong><small>{{ hostOf(entry.url) }}</small></span>
            <time>{{ timeOf(entry.lastVisitedAt) }}</time>
          </button>
          <button class="history-remove" type="button" title="从历史记录中删除" aria-label="从历史记录中删除" @click="remove(entry)">×</button>
        </article>
      </section>
    </div>
    <p v-if="status" class="history-status" role="status">{{ status }}</p>
  </section>
  </div>
</template>

<style scoped>
.history { color: var(--text-primary); box-sizing: border-box; font: var(--size-body, 14px)/1.4 var(--shell-font); }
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
.history--page { width: min(860px, 100%); margin: 0 auto; }
.history-head { min-height: 56px; padding: 0 20px; display: flex; align-items: center; justify-content: space-between; }
.history--flyout .history-head { min-height: 44px; padding: 0 8px; }
.history--page .history-head { padding: 0 2px 12px; }
h1 { font-size: 16px; margin: 0; font-weight: 650; }
.history--page h1 { font-size: 28px; letter-spacing: -.02em; }
.history-actions { display: flex; gap: 6px; }
.history-actions button, .history-remove { width: 32px; height: 32px; border: 0; border-radius: 7px; background: transparent; color: inherit; display: grid; place-items: center; cursor: pointer; }
.history-actions button:hover, .history-remove:hover { background: var(--surface-hover); }
.history-search { margin: 0 8px 8px; height: 34px; padding: 0 10px; border: 1px solid var(--stroke-control); border-radius: 7px; display: flex; align-items: center; gap: 8px; background: var(--surface-input); }
.history-search:focus-within { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
.history--page .history-search { width: min(620px, 100%); height: 40px; margin: 0 0 18px; border-radius: var(--radius-pill); background: var(--surface-toolbar); }
.history-search :deep(.shell-icon) { width: 16px; height: 16px; color: var(--text-secondary); }
.history-search input { flex: 1; border: 0; outline: 0; background: transparent; color: inherit; font: inherit; }
.history-tabs { display: flex; gap: 20px; padding: 0 12px 5px; border-bottom: 1px solid var(--stroke-divider); color: var(--text-secondary); font-size: 12px; white-space: nowrap; }
.history-tabs span { padding: 5px 0 7px; }
.history-tabs span:not(.active) { opacity: .65; }
.history-tabs .active { color: var(--text-primary); border-bottom: 2px solid var(--accent); font-weight: 600; }
.history-list { flex: 1; overflow-y: auto; overflow-x: hidden; min-height: 120px; max-height: 450px; padding: 0 4px 6px; }
.history--page .history-list { max-height: none; overflow: visible; padding: 8px 12px 18px; border: 1px solid var(--stroke-divider); border-radius: 12px; background: var(--surface-toolbar); box-shadow: 0 1px 2px rgb(0 0 0 / 5%); }
.history-group h2 { margin: 12px 8px 6px; font-size: 12px; color: var(--text-secondary); font-weight: 600; }
.history--page .history-group h2 { margin: 16px 10px 8px; font-size: 13px; color: var(--text-primary); }
.history-row { display: flex; min-height: 48px; border-radius: 7px; }
.history--page .history-row { min-height: 56px; }
.history-row:hover { background: var(--surface-hover); }
.history-open { min-width: 0; flex: 1; border: 0; background: transparent; color: inherit; display: flex; align-items: center; gap: 9px; padding: 5px 4px 5px 8px; cursor: pointer; text-align: left; }
.site-mark { width: 24px; height: 24px; border-radius: 50%; background: var(--surface-muted); display: grid; place-items: center; font-size: 11px; font-weight: 700; }
.history-copy { min-width: 0; flex: 1; display: grid; gap: 2px; }
.history-copy strong, .history-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.history-copy strong { font-size: 12px; font-weight: 500; }
.history-copy small { color: var(--text-secondary); font-size: 11px; }
.history--page .history-copy strong { font-size: 14px; }
.history--page .history-copy small { font-size: 12px; }
time { color: var(--text-secondary); font-size: 11px; margin-left: 8px; }
.history-remove { flex: none; align-self: center; font-size: 21px; }
.history-empty { margin: 48px 20px; text-align: center; color: var(--text-secondary); }
.history-status { margin: 0 20px 12px; color: var(--text-error); font-size: 13px; }
@media (max-width: 680px) { .history-page-frame { padding: 20px 16px 48px; } }
</style>
