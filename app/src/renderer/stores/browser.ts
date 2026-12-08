import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'
import type { BrowserCommand, BrowserState } from '../../shared/browser'
import { setUiLocale, t } from '../locale'

/**
 * 浏览器投影状态（架构 §3 外壳：Vue 3 + Pinia，瞬态交互留在组件内）。
 * 主进程持业务权威，这里只缓存最近一次投影并按 revision 丢弃过期快照。
 */
export const useBrowserStore = defineStore('browser', () => {
  const snapshot = shallowRef<BrowserState>()
  const message = ref('')
  /**
   * 当前要显示的**一次性轻提示**。
   *
   * `seq` 让外壳能区分"又来了同一条"与"还是上一条"——
   * 连续两次填充同一个站点时，文案一样但必须各闪一次。
   */
  const hint = ref<{ text: string; durationMs: number; seq: number } | undefined>()
  const active = computed(() =>
    snapshot.value?.tabs.find((tab) => tab.id === snapshot.value?.activeId))
    let detach: (() => void) | undefined
  let detachHint: (() => void) | undefined

  function apply(update: BrowserState): void {
    if (snapshot.value && update.revision < snapshot.value.revision) return
    snapshot.value = update
    setUiLocale(update.settings.locale)
  }

  async function run(command: BrowserCommand): Promise<boolean> {
    message.value = ''
    try {
      const result = await window.baoBrowser.run(command)
      if (result.ok) {
        apply(result.state)
        return true
      }
      message.value = t(result.message)
    } catch {
      message.value = t('浏览器操作失败')
    }
    return false
  }

  function connect(): void {
    if (detach) return
    detach = window.baoBrowser.subscribe(apply)
    /*
     * 一次性轻提示（自动填充完成等）。
     *
     * 走 `onHint` 而不是投影：它是**事件**，发生一次推一次。
     * 塞进 `BrowserState` 会让每次广播都带上它，外壳还得自己判新旧。
     */
    detachHint = window.baoBrowser.onHint((incoming) => {
      hint.value = {
        text: incoming.text,
        durationMs: incoming.durationMs,
        seq: (hint.value?.seq ?? 0) + 1
      }
    })
    void run({ type: 'snapshot' })
  }

  function disconnect(): void {
    detach?.()
    detachHint?.()
    detach = undefined
    detachHint = undefined
  }

  return { snapshot, message, hint, active, apply, run, connect, disconnect }
})
