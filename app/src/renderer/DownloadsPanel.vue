<script setup lang="ts">
import { t, uiLocale } from './locale'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { downloadFailures } from '../shared/downloads'
import type { DownloadAction, DownloadEntry, DownloadState } from '../shared/downloads'
import ShellIcon from './ShellIcon.vue'
import ToolbarPinButton from './ToolbarPinButton.vue'
import './overlay-panel.css'

const props = withDefaults(defineProps<{ mode?: 'flyout' | 'page' }>(), { mode: 'flyout' })
const isPage = computed(() => props.mode === 'page')
const card = ref<HTMLElement>()
const entries = ref<DownloadEntry[]>([])
const ready = ref(false)
const readFailed = ref(false)
const storageFailed = ref(false)
const message = ref('')
const fileActionError = ref<{ id: number; text: string }>()
const pending = ref(new Set<number>())
const actionMenu = ref<HTMLElement>()
const menuId = ref<number>()
const menuEntry = computed(() => entries.value.find(({ id }) => id === menuId.value))
let menuRow: HTMLElement | undefined
let menuPoint = { x: 0, y: 0 }
const query = ref('')
const filter = ref<'all' | 'active' | 'completed' | 'attention' | 'cancelled'>('all')
const addDialog = ref<HTMLDialogElement>()
const clearDialog = ref<HTMLDialogElement>()
const address = ref('')
const adding = ref(false)
const clearing = ref(false)
const dialogError = ref('')
const timestamp = computed(() => new Intl.DateTimeFormat(uiLocale.value, { dateStyle: 'medium', timeStyle: 'short' }))
const states: Record<DownloadState, string> = {
  choosing: '等待选择保存位置', progressing: '下载中', paused: '已暂停',
  interrupted: '下载中断', stopped: '已中断', completed: '已完成', cancelled: '已取消', failed: '下载失败'
}
let timer = 0
let height = 0
let mounted = false

const visibleEntries = computed(() => {
  if (!isPage.value) return entries.value
  const term = query.value.trim().toLowerCase()
  return entries.value.filter((entry) => {
    if (term && ![entry.name, entry.source].some((text) => text.toLowerCase().includes(term))) return false
    switch (filter.value) {
      case 'active': return entry.state === 'choosing' || entry.state === 'progressing' || entry.state === 'paused'
      case 'attention': return entry.state === 'failed' || entry.state === 'stopped' || entry.state === 'interrupted'
      case 'completed': return entry.state === 'completed'
      case 'cancelled': return entry.state === 'cancelled'
      default: return true
    }
  })
})
const hasRemovable = computed(() => entries.value.some((entry) => entry.canRemove))

function bytes(value: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const index = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(1, value)) / 10))
  return `${(value / 1024 ** index).toLocaleString(uiLocale.value, { maximumFractionDigits: 1 })} ${units[index]}`
}

function showsProgress(state: DownloadState): boolean {
  return state === 'progressing' || state === 'paused' || state === 'interrupted' || state === 'stopped'
}

function canPause(entry: DownloadEntry): boolean {
  return entry.state === 'progressing' && entry.canPause === true
}

function hasActions(entry: DownloadEntry): boolean {
  return Boolean(canPause(entry) || entry.canResume || entry.canCancel || entry.canOpenSource ||
    entry.canRestart || entry.canReveal || entry.canTrash || entry.canRemove)
}

function positionMenu(): void {
  const menu = actionMenu.value
  if (!menu || menuId.value === undefined) return
  const bounds = menu.getBoundingClientRect()
  const gutter = isPage.value ? 8 : 10
  menu.style.left = Math.max(gutter, Math.min(menuPoint.x, innerWidth - bounds.width - gutter)) + 'px'
  menu.style.top = Math.max(gutter, Math.min(menuPoint.y, innerHeight - bounds.height - gutter)) + 'px'
}

function closeMenu(restoreFocus = false): void {
  actionMenu.value?.hidePopover()
  menuId.value = undefined
  if (restoreFocus) menuRow?.focus({ preventScroll: true })
  menuRow = undefined
}

async function showActions(entry: DownloadEntry, event: MouseEvent | KeyboardEvent): Promise<void> {
  if (!hasActions(entry) || pending.value.has(entry.id)) return
  if (!(event.currentTarget instanceof HTMLElement)) return
  menuRow = event.currentTarget
  const anchor = menuRow.getBoundingClientRect()
  menuPoint = event instanceof MouseEvent && event.type === 'contextmenu' && (event.clientX || event.clientY)
    ? { x: event.clientX, y: event.clientY }
    : { x: anchor.left + 8, y: anchor.bottom + 4 }
  menuId.value = entry.id
  await nextTick()
  if (menuId.value !== entry.id || !actionMenu.value) return
  actionMenu.value.showPopover()
  positionMenu()
  actionMenu.value.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
}

function onRowKeydown(entry: DownloadEntry, event: KeyboardEvent): void {
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
  event.preventDefault()
  void showActions(entry, event)
}

function dismissMenuOutside(event: PointerEvent): void {
  if (menuId.value === undefined || !(event.target instanceof Node)) return
  if (!actionMenu.value?.contains(event.target)) closeMenu()
}

function onDocumentKey(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  if (menuId.value !== undefined) {
    event.preventDefault()
    closeMenu(true)
  } else if (!isPage.value) {
    event.preventDefault()
    void window.baoOverlay.closeQuick(true)
  }
}

function moveMenuFocus(event: KeyboardEvent): void {
  const items = Array.from(actionMenu.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
  const index = items.indexOf(document.activeElement as HTMLButtonElement)
  switch (event.key) {
    case 'ArrowDown': items[(index + 1) % items.length]?.focus(); break
    case 'ArrowUp': items[(index <= 0 ? items.length : index) - 1]?.focus(); break
    case 'Home': items[0]?.focus(); break
    case 'End': items.at(-1)?.focus(); break
    case 'Tab': closeMenu(true); return
    default: return
  }
  event.preventDefault()
}

function useMenuAction(action: (entry: DownloadEntry) => Promise<void>): void {
  const entry = menuEntry.value
  closeMenu(true)
  if (entry) void action(entry)
}

async function poll(): Promise<void> {
  try {
    const snapshot = await window.baoDownloads.list()
    entries.value = snapshot.entries
    if (fileActionError.value) {
      const entry = entries.value.find(({ id }) => id === fileActionError.value?.id)
      if (!entry || entry.fileUnavailable || entry.fileTrashed) fileActionError.value = undefined
    }
    if (menuId.value !== undefined && (!menuEntry.value || !hasActions(menuEntry.value))) closeMenu()
    storageFailed.value = snapshot.storageFailed
    readFailed.value = false
  } catch {
    readFailed.value = true
  }
  if (!mounted) return
  ready.value = true
  await nextTick()
  if (!mounted) return
  if (!isPage.value) {
    const measured = Math.min(420, Math.max(110, card.value?.scrollHeight ?? 0))
    if (measured !== height) {
      height = measured
      void window.baoOverlay.resizeQuick(height, 'downloads')
    }
  }
  timer = window.setTimeout(() => { void poll() }, 350)
}

async function control(entry: DownloadEntry, action: DownloadAction): Promise<void> {
  pending.value.add(entry.id)
  message.value = ''
  try {
    if (!await window.baoDownloads.control(entry.id, action)) message.value = t('任务状态已变化。')
  } catch {
    message.value = t('暂时无法操作下载任务。')
  } finally {
    pending.value.delete(entry.id)
  }
}

async function actOnFile(entry: DownloadEntry, action: 'reveal' | 'trash'): Promise<void> {
  pending.value.add(entry.id)
  fileActionError.value = undefined
  try {
    const result = await window.baoDownloads[action](entry.id)
    if (result !== 'unavailable') {
      if (result !== 'ok' || action === 'trash') {
        entries.value = entries.value.map((item) => item.id === entry.id
          ? {
              ...item, canReveal: false, canTrash: false,
              ...(result === 'ok' ? { fileTrashed: true } : { fileUnavailable: result })
            }
          : item)
      }
      return
    }
  } catch {} finally {
    pending.value.delete(entry.id)
  }
  fileActionError.value = {
    id: entry.id,
    text: action === 'trash' ? t('无法将文件移到回收站。') : t('暂时无法在文件夹中显示。')
  }
}

const reveal = (entry: DownloadEntry) => actOnFile(entry, 'reveal')
const trash = (entry: DownloadEntry) => actOnFile(entry, 'trash')

function statusText(entry: DownloadEntry): string {
  if (entry.fileTrashed) return t('已删除')
  if (entry.fileUnavailable) return entry.fileUnavailable === 'missing' ? t('已移动或删除') : t('原文件已更换')
  return entry.failure === 'network' ? t('连接中断') : t(states[entry.state])
}

async function openSource(entry: DownloadEntry): Promise<void> {
  pending.value.add(entry.id)
  message.value = ''
  try {
    if (await window.baoDownloads.openSource(entry.id)) {
      if (!isPage.value) await window.baoOverlay.closeQuick(false)
      return
    }
    message.value = t('暂时无法打开原网页。')
  } catch {
    message.value = t('暂时无法打开原网页。')
  } finally {
    pending.value.delete(entry.id)
  }
}

async function openPage(): Promise<void> {
  try {
    if (await window.baoDownloads.openPage()) {
      await window.baoOverlay.closeQuick(false)
      return
    }
  } catch {}
  message.value = t('无法打开下载管理页。')
}

async function openSettings(): Promise<void> {
  try {
    if (await window.baoDownloads.openSettings()) return
  } catch {}
  message.value = t('无法打开下载设置。')
}

async function remove(entry: DownloadEntry): Promise<void> {
  pending.value.add(entry.id)
  message.value = ''
  try {
    if (await window.baoDownloads.remove(entry.id)) {
      entries.value = entries.value.filter(({ id }) => id !== entry.id)
      return
    }
  } catch {} finally {
    pending.value.delete(entry.id)
  }
  message.value = t('无法移除下载记录。')
}

function showDialog(dialog: HTMLDialogElement | undefined): void {
  dialogError.value = ''
  dialog?.showModal()
}

async function clearRecords(): Promise<void> {
  clearing.value = true
  dialogError.value = ''
  try {
    if (await window.baoDownloads.clear()) {
      entries.value = entries.value.filter((entry) => !entry.canRemove)
      clearDialog.value?.close()
      return
    }
    dialogError.value = t('无法清除下载记录。')
  } catch {
    dialogError.value = t('无法清除下载记录。')
  } finally {
    clearing.value = false
  }
}

async function addDownload(): Promise<void> {
  if (adding.value) return
  adding.value = true
  dialogError.value = ''
  try {
    const result = await window.baoDownloads.add(address.value)
    if (result === 'started') {
      address.value = ''
      filter.value = 'all'
      query.value = ''
      addDialog.value?.close()
    } else if (result === 'invalid') {
      dialogError.value = t('请输入无查询参数的公开 HTTP 或 HTTPS 直链。')
    } else if (result === 'unavailable') {
      dialogError.value = t('暂时无法添加下载。')
    }
  } catch {
    dialogError.value = t('暂时无法添加下载。')
  } finally {
    adding.value = false
  }
}

async function restart(entry: DownloadEntry): Promise<void> {
  pending.value.add(entry.id)
  message.value = ''
  try {
    const result = await window.baoDownloads.restart(entry.id)
    if (result === 'unavailable' || result === 'invalid') message.value = t('无法重新下载。')
  } catch {
    message.value = t('无法重新下载。')
  } finally {
    pending.value.delete(entry.id)
  }
}

onMounted(() => {
  mounted = true
  document.addEventListener('pointerdown', dismissMenuOutside, true)
  document.addEventListener('keydown', onDocumentKey, true)
  window.addEventListener('resize', positionMenu)
  void poll()
})
onBeforeUnmount(() => {
  mounted = false
  window.clearTimeout(timer)
  document.removeEventListener('pointerdown', dismissMenuOutside, true)
  document.removeEventListener('keydown', onDocumentKey, true)
  window.removeEventListener('resize', positionMenu)
})
</script>

<template>
  <div :class="isPage ? 'downloads-page' : 'downloads-frame'">
    <section ref="card" :class="isPage ? 'downloads-page-content' : 'overlay-card overlay-menu quick downloads-card'"
      :role="isPage ? 'main' : 'dialog'" aria-labelledby="downloads-title">
      <header :class="isPage ? 'downloads-page-head' : 'overlay-menu-head'">
        <h1 v-if="isPage" id="downloads-title">{{ t('下载') }}</h1>
        <h2 v-else id="downloads-title" class="overlay-title">{{ t('下载') }}</h2>
        <div v-if="isPage" class="downloads-header-actions">
          <button type="button" class="overlay-button" @click="openSettings">{{ t('下载设置') }}</button>
          <button type="button" class="overlay-button" @click="showDialog(addDialog)">{{ t('添加直链') }}</button>
          <button type="button" class="overlay-button" :disabled="!hasRemovable" @click="showDialog(clearDialog)">{{ t('清除已结束记录') }}</button>
        </div>
        <div v-else class="downloads-header-actions">
          <button type="button" class="overlay-icon-button" :title="t('打开下载管理页')" :aria-label="t('打开下载管理页')" @click="openPage">
            <ShellIcon name="open-page" />
          </button>
          <ToolbarPinButton view="downloads" @failure="message = $event" />
        </div>
      </header>
      <div v-if="isPage" class="downloads-filters">
        <label class="downloads-search">
          <ShellIcon name="search" />
          <input v-model="query" type="search" :aria-label="t('搜索下载')" :placeholder="t('按文件名或站点搜索')">
        </label>
        <label class="downloads-filter">
          <select v-model="filter" :aria-label="t('按下载状态筛选')">
            <option value="all">{{ t('所有状态') }}</option>
            <option value="active">{{ t('进行中') }}</option>
            <option value="completed">{{ t('已完成') }}</option>
            <option value="attention">{{ t('失败和中断') }}</option>
            <option value="cancelled">{{ t('已取消') }}</option>
          </select>
          <ShellIcon name="chevron" class="downloads-filter-chevron" />
        </label>
      </div>
      <p v-if="message || readFailed" class="overlay-error" role="status">{{ message || t('暂时无法读取下载。') }}</p>
      <p v-if="storageFailed" class="overlay-error" role="status">{{ t('部分下载记录可能未保存。') }}</p>
      <p v-if="ready && !readFailed && !visibleEntries.length" class="overlay-empty">
        {{ query || filter !== 'all' ? t('没有匹配的下载记录') : t('还没有下载记录') }}
      </p>
      <ul v-if="visibleEntries.length" class="downloads-list">
        <li v-for="entry in visibleEntries" :key="entry.id" class="download-row"
          :tabindex="hasActions(entry) ? 0 : undefined" @contextmenu.prevent="showActions(entry, $event)"
          @keydown="onRowKeydown(entry, $event)">
          <div class="download-main">
            <div class="download-info">
              <div class="download-name" :class="{ 'file-unavailable': entry.fileTrashed || entry.fileUnavailable }" :title="entry.name">{{ entry.name }}</div>
              <div class="download-detail overlay-meta">
                <span>{{ statusText(entry) }}</span>
                <span class="download-source" :title="entry.source">{{ entry.source }}</span>
                <time v-if="isPage && entry.startedAt" :datetime="new Date(entry.startedAt).toISOString()">{{ timestamp.format(entry.startedAt) }}</time>
              </div>
            </div>
            <button v-if="entry.canReveal" type="button" class="overlay-icon-button download-reveal"
              :aria-label="t('在文件夹中显示')" :title="t('在文件夹中显示')" :disabled="pending.has(entry.id)" @click="reveal(entry)">
              <ShellIcon name="folder" />
            </button>
            <button v-if="entry.canTrash" type="button" class="overlay-icon-button download-reveal"
              :aria-label="t('删除文件')" :title="t('删除文件（移到回收站）')" :disabled="pending.has(entry.id)" @click="trash(entry)">
              <ShellIcon name="trash" />
            </button>
            <button v-if="entry.canRemove" type="button" class="overlay-icon-button download-reveal"
              :aria-label="t('移除下载记录')" :title="t('移除下载记录')" :disabled="pending.has(entry.id)" @click="remove(entry)">
              <ShellIcon name="close" />
            </button>
          </div>
          <p v-if="entry.failure" class="overlay-error" role="status">{{ t(downloadFailures[entry.failure].text) }}</p>
          <p v-if="fileActionError?.id === entry.id" class="overlay-error" role="status">{{ fileActionError.text }}</p>
          <template v-if="showsProgress(entry.state)">
            <progress v-if="entry.totalBytes !== null || entry.state === 'progressing'"
              :aria-label="t('{0}的下载进度', entry.name)"
              :value="entry.totalBytes === null ? undefined : entry.receivedBytes"
              :max="entry.totalBytes ?? 1"
            />
            <div class="download-detail overlay-meta">
              {{ bytes(entry.receivedBytes) }}<template v-if="entry.totalBytes !== null"> / {{ bytes(entry.totalBytes) }}</template>
            </div>
          </template>
          <div v-if="canPause(entry) || entry.canResume || entry.canCancel || entry.canOpenSource || (isPage && entry.canRestart)"
            class="download-actions">
            <button v-if="canPause(entry)" type="button" class="overlay-button" :disabled="pending.has(entry.id)"
              @click="control(entry, 'pause')">{{ t('暂停') }}</button>
            <button v-if="entry.canResume" type="button" class="overlay-button" :disabled="pending.has(entry.id)"
              @click="control(entry, 'resume')">{{ t('继续') }}</button>
            <button v-if="entry.canCancel" type="button" class="overlay-button"
              :disabled="pending.has(entry.id)" @click="control(entry, 'cancel')">{{ t('取消') }}</button>
            <button v-if="entry.canOpenSource" type="button" class="overlay-button" :disabled="pending.has(entry.id)"
              @click="openSource(entry)">{{ t('返回原网页') }}</button>
            <button v-if="isPage && entry.canRestart" type="button" class="overlay-button" :disabled="pending.has(entry.id)"
              @click="restart(entry)">{{ t('重新下载') }}</button>
          </div>
        </li>
      </ul>
    </section>
    <div ref="actionMenu" popover="manual" role="menu" :aria-label="t('下载操作')"
      class="overlay-card download-menu" @keydown="moveMenuFocus">
      <template v-if="menuEntry">
        <button v-if="canPause(menuEntry)" type="button" role="menuitem" @click="useMenuAction((entry) => control(entry, 'pause'))">{{ t('暂停') }}</button>
        <button v-if="menuEntry.canResume" type="button" role="menuitem" @click="useMenuAction((entry) => control(entry, 'resume'))">{{ t('继续') }}</button>
        <button v-if="menuEntry.canCancel" type="button" role="menuitem" @click="useMenuAction((entry) => control(entry, 'cancel'))">{{ t('取消') }}</button>
        <button v-if="menuEntry.canRestart" type="button" role="menuitem" @click="useMenuAction(restart)">{{ t('重新下载') }}</button>
        <button v-if="menuEntry.canOpenSource" type="button" role="menuitem" @click="useMenuAction(openSource)">{{ t('返回原网页') }}</button>
        <button v-if="menuEntry.canReveal" type="button" role="menuitem" @click="useMenuAction(reveal)">{{ t('在文件夹中显示') }}</button>
        <button v-if="menuEntry.canTrash" type="button" role="menuitem" @click="useMenuAction(trash)" :title="t('移到回收站')">{{ t('删除文件') }}</button>
        <button v-if="menuEntry.canRemove" type="button" role="menuitem" @click="useMenuAction(remove)">{{ t('移除下载记录') }}</button>
      </template>
    </div>
    <template v-if="isPage">
      <dialog ref="addDialog" class="downloads-dialog overlay-card" aria-labelledby="add-download-title" @cancel.prevent="!adding && addDialog?.close()">
        <form @submit.prevent="addDownload">
          <h2 id="add-download-title">{{ t('添加直链') }}</h2>
          <label for="download-address">{{ t('公开下载地址') }}</label>
          <input id="download-address" v-model.trim="address" type="url" autocomplete="off" required autofocus placeholder="https://…">
          <p v-if="dialogError" class="overlay-error" role="status">{{ dialogError }}</p>
          <div class="downloads-dialog-actions">
            <button type="button" class="overlay-button" :disabled="adding" @click="addDialog?.close()">{{ t('取消') }}</button>
            <button type="submit" class="overlay-button" :disabled="adding">{{ t('下载') }}</button>
          </div>
        </form>
      </dialog>
      <dialog ref="clearDialog" class="downloads-dialog overlay-card" role="alertdialog" aria-labelledby="clear-download-title"
        aria-describedby="clear-download-description" @cancel.prevent="!clearing && clearDialog?.close()">
        <h2 id="clear-download-title">{{ t('清除已结束的下载记录？') }}</h2>
        <p id="clear-download-description">{{ t('此操作仅清除记录。已保存的文件和仍可管理的临时任务将保留。') }}</p>
        <p v-if="dialogError" class="overlay-error" role="status">{{ dialogError }}</p>
        <div class="downloads-dialog-actions">
          <button type="button" class="overlay-button" autofocus :disabled="clearing" @click="clearDialog?.close()">{{ t('取消') }}</button>
          <button type="button" class="overlay-button danger" :disabled="clearing" @click="clearRecords">{{ t('清除') }}</button>
        </div>
      </dialog>
    </template>
  </div>
</template>

<style scoped>
.downloads-frame {
  box-sizing: border-box;
  height: 100vh;
  padding: 0 var(--overlay-gutter-x, 6px) var(--overlay-gutter-bottom, 10px);
}
.downloads-list { list-style: none; margin: 0; padding: 0; }
.download-row { padding: 10px 8px; border-radius: var(--radius-control); }
.download-row:hover, .download-row:focus-visible { background: var(--surface-hover); }
.download-row + .download-row { border-top: 1px solid var(--stroke-divider); }
.download-main { display: flex; align-items: center; gap: 8px; }
.download-info { flex: 1; min-width: 0; }
.download-reveal { flex: none; }
.download-row :is(.overlay-icon-button, .overlay-button):hover:not(:disabled),
.download-row :is(.overlay-icon-button, .overlay-button):focus-visible {
  background: var(--surface-pressed);
}
.download-name, .download-source { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.download-name.file-unavailable { text-decoration: line-through; color: var(--text-secondary); }
.download-detail { display: flex; gap: 8px; margin-top: 2px; }
.download-detail > span:first-child { flex: none; }
progress { display: block; width: 100%; height: 6px; margin-top: 8px; accent-color: var(--accent); }
.download-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
.download-menu {
  position: fixed;
  inset: auto;
  margin: 0;
  width: min(174px, calc(100vw - 20px));
  max-height: calc(100vh - 20px);
  border: 1px solid var(--stroke-divider);
}
.download-menu button { display: block; width: 100%; min-height: 30px; border-radius: var(--radius-control); padding: 4px 9px; text-align: start; }
.download-menu button:hover, .download-menu button:focus-visible { background: var(--surface-hover); }
.downloads-header-actions, .downloads-dialog-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.downloads-page {
  box-sizing: border-box;
  min-height: 100vh;
  background: var(--surface-page);
  color: var(--text-primary);
  padding: 32px clamp(14px, 5vw, 48px) 60px;
  font: var(--size-body, 14px)/1.5 var(--shell-font);
}
.downloads-page-content { width: min(860px, 100%); margin: 0 auto; }
:where(.downloads-page .overlay-button) {
  background: transparent;
  color: inherit;
  font-family: inherit;
  cursor: pointer;
}
:where(.downloads-page) button:disabled { cursor: default; opacity: .55; }
.downloads-page-head { display: flex; gap: 12px; align-items: center; justify-content: space-between; margin-bottom: 18px; flex-wrap: wrap; }
.downloads-page-head h1 { margin: 0; font-size: 28px; font-weight: 650; }
.downloads-filters { display: flex; gap: 10px; margin-bottom: 16px; flex-wrap: wrap; }
.downloads-search, .downloads-filters select, .downloads-dialog input {
  box-sizing: border-box; min-height: 36px; border: 1px solid var(--stroke-control);
  border-radius: var(--radius-control); background: var(--surface-input); color: inherit; font: inherit;
}
.downloads-search { flex: 1 1 220px; display: flex; align-items: center; gap: 8px; padding: 0 10px; }
.downloads-search input { flex: 1; min-width: 0; background: transparent; color: inherit; font: inherit; border: 0; outline: 0; }
.downloads-search:focus-within { box-shadow: inset 0 0 0 1px var(--accent); border-color: var(--accent); }
/*
 * 状态筛选用自己的箭头，不画内核那支。
 *
 * 原生 `<select>` 的下拉箭头由内核按固定的右内距画，`padding-right` 管不到它：追加内距只会把
 * 文字推离箭头，箭头本身仍然贴着右边框（2026-12-07 反馈「所有状态的展开箭头紧贴右边框」）。
 * 所以 `appearance: none` 去掉原生箭头，改用外壳同一套 `ShellIcon`（`currentColor`，
 * 深浅色自动跟随），间距按设置页 `.engine-trigger` 的口径：右内距 10px、图标 12px、与文字隔 8px。
 */
.downloads-filter { position: relative; display: flex; align-items: center; flex: none; }
.downloads-filter select { padding: 0 30px 0 10px; appearance: none; }
.downloads-filter-chevron {
  position: absolute;
  top: 50%;
  right: 10px;
  translate: 0 -50%;
  width: 12px;
  height: 12px;
  color: var(--text-secondary);
  pointer-events: none;
}
.downloads-page .downloads-list {
  overflow: hidden;
  background: var(--surface-toolbar);
  border: 1px solid var(--stroke-divider);
  border-radius: 12px;
}
.downloads-page .download-row { padding: 12px 18px; border-radius: 0; }
.download-detail time { flex: none; }
.downloads-dialog { width: min(420px, calc(100vw - 32px)); box-sizing: border-box; padding: 20px; color: inherit; }
.downloads-dialog::backdrop { background: rgb(0 0 0 / 25%); }
.downloads-dialog h2 { font-size: 18px; margin: 0 0 12px; }
.downloads-dialog input { width: 100%; padding: 0 10px; margin-top: 4px; }
.downloads-dialog-actions { justify-content: flex-end; margin-top: 16px; }
</style>

<style>
html:has(.downloads-page), body:has(.downloads-page) { margin: 0; }
</style>
