<script setup lang="ts">
import { t } from './locale'
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import ShellIcon from './ShellIcon.vue'
import { applyShellTheme, initialShellTheme } from './theme'
import type { PasswordSaveDecision } from '../shared/password-prompt'
import './overlay-panel.css'

/**
 * 保存密码提示（P 系列 P2-UI Phase B）。
 *
 * ## 载体
 *
 * 与崩溃恢复气泡**共用同一个叠加层视图**，语义也是警示对话框（失焦不关、必须回答）。
 *
 * ## 样式为什么必须照抄会话气泡
 *
 * 2026-12-07 用户实测：「气泡出现了，样式不对，位置有点奇怪」。
 * 第一版我用了自己编的类名（`bubble-head` / `bubble-foot`），
 * 而叠加层文档的样式全部来自 `overlay-panel.css` 与会话气泡自己那套
 * `overlay-card` → `session-bubble-*`。自己编的类名一条规则都不匹配，
 * 于是它只是个裸 `<section>`——位置与外观都靠主进程给的矩形撑着。
 *
 * 现在逐类名对齐：`bubble-frame` / `overlay-card` / `*-head` / `*-title` /
 * `*-message` / `*-actions` / `overlay-button primary`。
 *
 * ## 高度上报也不能漏
 *
 * 会话气泡用 `ResizeObserver` + `resizeBubble()` 把自己量出来的高度报给主进程，
 * 主进程据此设叠加层视图的高度。漏了这一步，视图就会停在初始高度
 * （150px）——内容短了留白、长了被裁。这也是"位置奇怪"的一部分原因。
 */
const props = defineProps<{
  promptId: string
  host: string
  username: string
  /** 「保存」还是「更新」（保险库里已有同账号时是后者）。 */
  action: 'save' | 'update'
}>()

const panel = ref<HTMLElement>()
const primaryButton = ref<HTMLButtonElement>()
const busy = ref(false)
let detach: (() => void) | undefined
let observer: ResizeObserver | undefined
let lastSentHeight = 0

/** 空账号不留白：留白会让用户以为界面出错。 */
const account = (): string => props.username || t('（无账号名）')

const title = (): string =>
  props.action === 'update' ? t('更新这个账号的密码？') : t('保存这个密码？')

/** 与其它叠加层同一套高度上报：报卡片高度，主进程加投影边距后设视图高度。 */
function measure(): void {
  const element = panel.value
  if (!element) return
  const contentHeight = element.scrollHeight
  if (contentHeight < 40) return
  const next = contentHeight + 2
  if (Math.abs(next - lastSentHeight) < 1) return
  lastSentHeight = next
  void window.baoOverlay.resizeBubble(next)
}

/**
 * 回答。
 *
 * **必须带 `id`**：主进程据此判迟到回答（提示已被新候选替换时丢弃这次回答）。
 * 走叠加层通道，不是外壳命令通道——叠加层是独立文档，没有 `baoBrowser`。
 */
async function answer(decision: PasswordSaveDecision): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    await window.baoOverlay.closePasswordBubble(props.promptId, decision === 'save')
  } finally {
    busy.value = false
  }
}

function onKeydown(event: KeyboardEvent): void {
  // Enter = 保存（警示对话框的默认按钮）；Esc = 不保存。
  if (event.key === 'Escape') {
    event.preventDefault()
    void answer('dismiss')
    return
  }
  if (event.key === 'Enter' && (event.target as HTMLElement | null)?.tagName !== 'BUTTON') {
    event.preventDefault()
    void answer('save')
  }
}

onMounted(() => {
  applyShellTheme(initialShellTheme())
  detach = window.baoOverlay.subscribe((event) => {
    if (event.type === 'bubble-opened') {
      applyShellTheme(event.theme)
      lastSentHeight = 0
      void nextTick(() => {
        primaryButton.value?.focus({ preventScroll: true })
        measure()
      })
    }
  })
  observer = new ResizeObserver(measure)
  if (panel.value) observer.observe(panel.value)
  void nextTick(measure)
})

onBeforeUnmount(() => {
  detach?.()
  observer?.disconnect()
})
</script>

<template>
  <div ref="panel" class="bubble-frame password-bubble-frame" @keydown="onKeydown">
    <section
      class="overlay-card password-bubble"
      role="alertdialog"
      aria-labelledby="password-save-title"
    >
      <header class="password-bubble-head">
        <ShellIcon name="lock" />
        <h2 id="password-save-title" class="password-bubble-title">{{ title() }}</h2>
        <button
          type="button"
          class="password-bubble-close"
          :title="t('不保存')"
          :aria-label="t('不保存')"
          @click="answer('dismiss')"
        >×</button>
      </header>

      <p class="password-bubble-message">
        {{ t('你在这个网站输入了密码，要保存吗？') }}
      </p>

      <p class="password-bubble-detail">
        <strong>{{ host }}</strong> · {{ account() }}
      </p>

      <footer class="password-bubble-actions">
        <button
          ref="primaryButton"
          type="button"
          class="overlay-button primary"
          :disabled="busy"
          @click="answer('save')"
        >{{ action === 'update' ? t('更新') : t('保存') }}</button>
      </footer>
    </section>
  </div>
</template>

<style>
/*
 * 与崩溃恢复气泡**逐条对齐**的样式。
 *
 * 为什么不能省：第一版我用了自己编的类名，叠加层文档里一条规则都不匹配，
 * 于是气泡是个裸 <section>——用户看到的就是「样式不对、位置奇怪」。
 * 叠加层是**独立文档**，外壳的样式不会带过来，这里必须自带。
 */
.password-bubble-frame {
  box-sizing: border-box;
  width: 100%;
  height: 100vh;
  padding: 0 var(--overlay-gutter-x, 12px) var(--overlay-gutter-bottom, 20px);
  display: flex;
  align-items: flex-start;
}

.password-bubble { padding: 8px 10px 10px; }

.password-bubble-head { display: flex; align-items: flex-start; gap: 8px; }
.password-bubble-head .shell-icon { width: 14px; height: 14px; margin-top: 3px; flex: none; }
.password-bubble-title {
  flex: 1;
  margin: 0;
  padding: 2px 0 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}
.password-bubble-close {
  display: grid; place-items: center; width: 22px; height: 22px; padding: 0;
  border-radius: 5px; color: var(--text-secondary); flex: none;
}
.password-bubble-close:hover { color: var(--text-primary); background: var(--surface-hover); }
.password-bubble-close:focus-visible { outline: 2px solid var(--stroke-focus-ring); outline-offset: -1px; }

.password-bubble-message { margin: 4px 0 0; font-size: 12px; line-height: 1.5; }
.password-bubble-detail {
  margin: 4px 0 0;
  font-size: 11px;
  color: var(--text-secondary);
  /* 站点名与账号可能很长：截断而不是撑宽卡片 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.password-bubble-detail strong { color: var(--text-primary); font-weight: 600; }

.password-bubble-actions { display: flex; justify-content: flex-end; gap: 6px; padding-top: 10px; }
.password-bubble-actions .overlay-button { min-width: 64px; }
</style>
