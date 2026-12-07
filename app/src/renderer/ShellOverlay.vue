<script setup lang="ts">
import { t } from './locale'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import type { BrowserCommand } from '../shared/browser'
import { browserEngines, hostOf } from '../shared/engine'
import type { BrowserEngine } from '../shared/engine'
import type { OverlayKind } from '../shared/overlay'
import { OVERLAY_INSET, OVERLAY_TOP_INSET } from './overlay-layout'
import ShellIcon from './ShellIcon.vue'
import { useBrowserStore } from './stores/browser'
import { applyShellTheme, initialShellTheme } from './theme'

const props = defineProps<{ kind: OverlayKind; text?: string }>()
const store = useBrowserStore()
const { snapshot, active, message } = storeToRefs(store)
const panel = ref<HTMLElement>()
const toast = ref(props.text ?? '')
watch(() => props.text, (value) => {
  if (value) toast.value = value
}, { immediate: true })
const busy = ref(false)
const host = computed(() => hostOf(active.value?.address ?? ''))
const pinned = computed(() => host.value ? active.value?.pinnedEngine : undefined)
const override = computed(() => pinned.value && pinned.value !== active.value?.engine)
const names = { ppapi: 'Flash', ruffle: 'Ruffle' }
let detach: (() => void) | undefined
let observer: ResizeObserver | undefined
let restoreSelection = false
/** 上一次上报的高度：用来抑制「测量 ↔ 设 bounds」的自激（与 QuickSettings 同一套做法）。 */
let lastSentHeight = 0

/**
 * 把面板的**内容高度**报给主进程。
 *
 * 必须用 `scrollHeight`（内容高度）而不是 `getBoundingClientRect().height`：
 * `.engine-panel` 自身就是 `.overlay-card`，带 `max-height: 100%` + `overflow: auto`，
 * 所以盒子高度**依赖当前视图高度**。用盒子高度会形成收缩反馈——
 * 视图矮 → 卡片被压矮 → 上报变小 → 主进程再把视图设矮。
 *
 * 2026-12-07 实测（`docs/reports/2026-12-07-smoke-concurrency-flake.md` §4）：
 * 旧写法每一步只净增 16 px（`next = innerHeight + 16`），从 42 px 爬到内容真正需要的
 * 201 px 要 **11 步、约 9.4 秒**；隐藏窗口（冒烟默认）里 `ResizeObserver` 投递被节流，
 * 这 9 秒里「记住当前引擎」在视口外不可命中，点击落到卡片外的投影边距上，
 * 又被主进程当成"点了外面"把面板收掉——于是等它的用例必然 30 s 超时。
 *
 * `scrollHeight` 与视图高度无关：实测卡片被压到 `rect=15.79` 时它仍稳定报 175
 * （`clientHeight` 只有 16，`scrollHeight 175`），因此一次上报就到位。
 *
 * 同一教训在 `QuickSettings.vue:46-52` 已经记录过一次，这里补齐。
 */
function measure(): void {
  const element = panel.value
  // 隐藏页（v-show）与本面板都没挂载时不要量：`getClientRects()` 为空说明没有布局盒。
  if (!element || element.getClientRects().length === 0) return
  const contentHeight = element.scrollHeight
  if (contentHeight < 40) return
  // +2：`scrollHeight` 不含边框，留一点余量避免"刚好相等"时冒出滚动条（同 QuickSettings）。
  const next = contentHeight + OVERLAY_TOP_INSET + OVERLAY_INSET + 2
  // 高度没变就不上报：ResizeObserver 会在视图 bounds 变化后再次触发，
  // 每帧都发会变成「测量 ↔ 设 bounds」的正反馈（实测每秒上万次 IPC）。
  if (Math.abs(next - lastSentHeight) < 1) return
  lastSentHeight = next
  void window.baoOverlay.resizePanel(next)
}

applyShellTheme(initialShellTheme())
watch(() => snapshot.value?.theme, (theme) => { if (theme) applyShellTheme(theme) })

async function focusSelected(): Promise<void> {
  await nextTick()
  panel.value?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus()
}

watch(() => active.value?.engine, () => {
  if (restoreSelection) {
    restoreSelection = false
    void focusSelected()
  }
})

async function submit(command: BrowserCommand): Promise<boolean> {
  if (busy.value) return false
  busy.value = true
  try {
    const ok = await store.run(command)
    if (!ok && message.value) await window.baoOverlay.reportFailure(message.value)
    return ok
  } finally {
    busy.value = false
  }
}

async function choose(engine: BrowserEngine): Promise<void> {
  // 插件缺失时「原生 Flash」是不可用档：不弹失败提示（那只会打断人），
  // 直接跳到设置页的 Flash 插件区，让用户看到导入入口。
  if (engine === 'ppapi' && snapshot.value?.flash === false) {
    // 先开设置页再关面板：`open-settings` 的发送者校验要求 panel 仍然可见。
    await store.run({ type: 'open-settings' })
    await window.baoOverlay.closePanel(false)
    return
  }
  // 已经在这个引擎上、或已经在这条切换的路上：只关面板。再发一次会让主进程取消重来。
  if (engine === active.value?.engine || engine === active.value?.pendingEngine) {
    await window.baoOverlay.closePanel()
    return
  }
  if (busy.value) return
  /**
   * **点了就关**（2026-11-27）：一次切换的 IPC 要等候选页加载完成才返回（实测 4 s，
   * 上限 15 s）。把面板挂在这个 await 上，等于让用户在等待期间看不到任何变化，
   * 期间的第二次点击还会被 `busy` 静默吞掉。回执改由两处承担——候选页已经挂进
   * 窗口开始加载（看得见的页面），快照里的 `pendingEngine` 让工具栏显示「正在切换」。
   */
  await window.baoOverlay.closePanel()
  void submit({ type: 'set-engine', engine })
}

async function setRule(remember: boolean, fromOverride = false): Promise<void> {
  if (await submit({ type: remember ? 'remember-engine' : 'forget-engine' }) && fromOverride) {
    await nextTick()
    panel.value?.querySelector<HTMLElement>('[role="switch"]')?.focus()
  }
}

function dismiss(): void { void window.baoOverlay.dismissToast() }

onMounted(() => {
  detach = window.baoOverlay.subscribe((event) => {
    if (event.type === 'toast') toast.value = event.text
    if (event.type === 'panel-opened') {
      // 打开事件带着当前主题（常驻文档 + 推送可能早于订阅）。
      applyShellTheme(event.theme)
      restoreSelection = !active.value
      void focusSelected()
      /**
       * 每次打开都要**重新量一次**，并把去重基线清掉。
       *
       * 外壳每次 `setPanel()` 都会先按自己的初始 bounds 设一次视图高度（可能是估算值）；
       * 若沿用上一次会话的 `lastSentHeight`，哪怕内容高度没变也会被去重跳过，
       * 视图就永远停在那个估算值上——正是本文件要修的那类"高度不收敛"。
       */
      lastSentHeight = 0
      void nextTick(() => measure())
    }
  })
  if (props.kind === 'panel' && panel.value) {
    // 首帧就先量一次：`ResizeObserver` 的首次回调要靠布局变化触发，
    // 而面板是"一开始就有内容"的常驻文档，等它触发等于白等一个不稳定周期。
    measure()
    observer = new ResizeObserver(() => measure())
    observer.observe(panel.value)
  }
  store.connect()
})

onBeforeUnmount(() => {
  observer?.disconnect()
  detach?.()
  store.disconnect()
})
</script>

<template>
  <div class="overlay-frame" :class="{ flyout: kind === 'panel' }" :style="kind === 'toast' ? { padding: `${OVERLAY_TOP_INSET}px ${OVERLAY_INSET}px ${OVERLAY_INSET}px` } : undefined">
    <section v-if="kind === 'panel'" id="engine-panel" ref="panel" class="engine-panel overlay-card overlay-menu" role="dialog" aria-labelledby="engine-heading">
      <h2 id="engine-heading" class="overlay-title">{{ t('渲染引擎') }}</h2>
      <div class="engine-choices" role="group" :aria-label="t('选择当前标签的引擎')">
        <button v-for="engine in browserEngines" :key="engine" type="button" class="overlay-row engine-choice"
          :aria-pressed="active?.engine === engine"
          :aria-busy="active?.pendingEngine === engine"
          :aria-disabled="!active || (engine === 'ppapi' && snapshot?.flash === false) ? 'true' : 'false'"
          :title="engine === 'ppapi' && snapshot?.flash === false
            ? t('未检测到 Flash 插件（已自动查找本机已安装的 Flash）。也可以把 pepflashplayer64.dll 放到：{0} ，然后重启。本产品不随包分发 Flash。', snapshot?.flashHint ?? '')
            : undefined"
          @click="choose(engine)">
          <span class="engine-symbol" :class="engine"><ShellIcon :name="engine === 'ppapi' ? 'flash' : 'ruffle'" /></span>
          <span>{{ names[engine] }}</span>
          <span class="overlay-meta">{{ active?.pendingEngine === engine ? t('正在切换…') : engine === 'ppapi' ? t('原生播放器') : t('兼容播放器') }}</span>
          <ShellIcon name="check" class="choice-check" />
        </button>
      </div>
      <div class="site-rule">
        <div class="site-head"><span class="overlay-label">{{ t('此站点') }}</span><span class="host overlay-meta" :title="host">{{ host || t('无站点') }}</span></div>
        <div v-if="!override" class="site-control">
          <span id="remember-label">{{ t('记住当前引擎') }}</span>
          <button type="button" role="switch" class="remember" aria-labelledby="remember-label"
            :title="host ? undefined : t('当前页面没有可保存规则的站点')" :aria-checked="!!pinned" :disabled="!host"
            @click="setRule(!pinned)"><span></span></button>
        </div>
        <template v-else-if="active && pinned">
          <p class="override-text">{{ t('已记住') }} {{ names[pinned] }} {{ t('· 当前使用') }} {{ names[active.engine] }}</p>
          <div class="site-actions">
            <button type="button" class="overlay-button primary" @click="setRule(true, true)">{{ t('改为记住') }} {{ names[active.engine] }}</button>
            <button type="button" class="overlay-button" @click="setRule(false, true)">{{ t('取消记住') }}</button>
          </div>
        </template>
      </div>
    </section>
    <div v-else-if="toast" class="toast" role="alert">
      <ShellIcon name="error" class="toast-icon" />
      <p>{{ t(toast) }}</p>
      <button type="button" :aria-label="t('关闭提示')" class="toast-close" @click="dismiss"><ShellIcon name="close" /></button>
    </div>
  </div>
</template>

<style>
.shell-overlay, .shell-overlay body { margin: 0; overflow: hidden; background: transparent; }
.shell-overlay { font: var(--size-body)/1.4 var(--shell-font); color: var(--text-primary); }
.overlay-frame *, .overlay-frame *::before, .overlay-frame *::after { box-sizing: border-box; }
:where(.overlay-frame button) { font: inherit; color: inherit; border: 0; background: transparent; }
.overlay-frame button:not(:disabled) { cursor: pointer; }
/* 面板里的行同飞窗：键盘焦点用整行高亮表示（Chrome 菜单的做法），不画环。
   只有真正的表单控件（主题开关的档位）才保留 2px 环。 */
.overlay-frame button:focus-visible { outline: none; background: var(--surface-hover); }
.overlay-frame .engine-choice[aria-pressed='true']:focus-visible {
  background: color-mix(in srgb, var(--engine-accent) 20%, var(--surface-toolbar));
}
.overlay-frame button:focus:not(:focus-visible) { outline: none; }

/* 面板与飞窗同一套分层：卡片（圆角 12 + 真投影）取 `overlay-panel.css` 的共用类，
   投影画在视图外扩出来的透明边距里（数值来自 `OVERLAY_GUTTER`，见 OverlayHost）。
   这里只留引擎档位与站点规则的排布。 */
.overlay-frame { box-sizing: border-box; width: 100%; height: 100vh; display: flex; align-items: flex-start; }
.overlay-frame.flyout { padding: 0 var(--overlay-gutter-x, 12px) var(--overlay-gutter-bottom, 20px); }
.toast {
  background: var(--surface-toolbar);
  /* 提示条也留了一圈透明边距（`ShellOverlay` 的 inline padding），所以同样用真投影。 */
  border: 0;
  border-radius: 12px;
  box-shadow: 0 1px 2px rgb(0 0 0 / 16%), 0 2px 6px rgb(0 0 0 / 10%);
}
.engine-choices { display: grid; gap: 2px; }
.engine-choice {
  display: grid; grid-template-columns: 22px 1fr auto 14px; gap: 7px; align-items: center;
  border: 1px solid transparent;
}
.engine-choice:not([aria-disabled='true']):hover, .toast-close:hover { background: var(--surface-hover); }
.engine-choice[aria-pressed='true'] {
  background: var(--surface-selected); border-color: color-mix(in srgb, var(--engine-accent) 20%, transparent);
}
.engine-symbol {
  display: grid; place-items: center; width: 22px; height: 22px; border-radius: 7px;
  background: color-mix(in srgb, currentColor 13%, transparent);
}
.engine-symbol.ppapi { color: var(--engine-flash); }
.engine-symbol.ruffle { color: var(--engine-ruffle); }
.engine-symbol .shell-icon { width: 13px; height: 13px; }
.choice-check { width: 14px; height: 14px; color: var(--engine-accent); visibility: hidden; }
.engine-choice[aria-pressed='true'] .choice-check { visibility: visible; }
.site-rule { margin-top: 6px; padding: 6px 6px 1px; border-top: 1px solid var(--stroke-divider); }
.site-head, .site-control { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.site-head .overlay-label { flex: none; padding: 0; }
.host {
  max-width: 76%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 4px;
  border: 1px solid var(--stroke-divider);
  background: var(--surface-page); border-radius: 5px;
}
.site-control { min-height: 27px; margin-top: 2px; }
.remember {
  width: 31px; height: 18px; border: 1px solid var(--stroke-control); border-radius: var(--radius-pill);
  background: var(--surface-page); padding: 2px; display: flex; align-items: center; flex: none;
}
.remember span { width: 12px; height: 12px; border-radius: 50%; background: var(--text-secondary); }
.remember[aria-checked='true'] { justify-content: end; background: var(--engine-accent); border-color: var(--engine-accent); }
.remember[aria-checked='true'] span { background: var(--surface-toolbar); }
.remember:disabled { opacity: .45; }
.override-text { margin: 4px 0 0; color: var(--engine-override); font-size: 12px; }
.site-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 5px; }
.toast { display: flex; align-items: flex-start; gap: 8px; padding: 8px; font-size: 12px; }
.toast p { flex: 1; margin: 2px 0; overflow-wrap: anywhere; }
.toast-icon { color: var(--text-error); margin-top: 2px; }
.toast-close { display: grid; place-items: center; width: 23px; height: 23px; padding: 0; border-radius: 5px; flex: none; }
.toast-close .shell-icon { width: 14px; height: 14px; }
@media (forced-colors: active) {
  .engine-choice[aria-pressed='true'] { border-color: Highlight; }
  .remember span { forced-color-adjust: none; background: ButtonText; }
  .remember[aria-checked='true'] span { background: Highlight; }
}
</style>
