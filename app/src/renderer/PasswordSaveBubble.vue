<script setup lang="ts">
import { t } from './locale'
import { computed, ref } from 'vue'
import ShellIcon from './ShellIcon.vue'
import type { PasswordSaveDecision } from '../shared/password-prompt'

/**
 * 保存密码提示（P 系列 P2-UI Phase B）。
 *
 * ## 载体
 *
 * 与崩溃恢复气泡**共用同一个叠加层视图**（`shell-overlays.ts`），
 * 语义也是警示对话框：失焦不关、必须回答一个决定。
 *
 * 为什么复用气泡而不是新做一个 toast：toast 是"信息"，会自动消失；
 * 保存密码是**需要用户决定的询问**，自动消失等于替用户选了"不保存"。
 *
 * ## 为什么只有「保存」和「×」
 *
 * Chromium 的 `SavePasswordPrompt` 也只有这两个（正文里有「绝不保存」链接，
 * 我们没有那种持久站点策略，所以不放）。
 * 「不保存」用右上角 × 表达——它是"这次不存"，不是"以后都别问"。
 *
 * ## 明文不在这里
 *
 * 组件只拿到 host / 账号 / 标题。明文留在主进程，用户点「保存」后由主进程
 * 从自己的内存槽里取——外壳进程从来没接触过密码。
 */
const props = defineProps<{
  promptId: string
  host: string
  username: string
  /** 「保存」还是「更新」（保险库里已有同账号时是后者）。 */
  action: 'save' | 'update'
}>()

const busy = ref(false)

/** 空账号不留白：留白会让用户以为界面出错。 */
const account = computed(() => props.username || t('（无账号名）'))

const title = computed(() =>
  props.action === 'update' ? t('更新这个账号的密码？') : t('保存这个密码？')
)

function answer(decision: PasswordSaveDecision): void {
  if (busy.value) return
  busy.value = true
  /*
   * 走**叠加层通道**（与崩溃恢复气泡同一条），不是外壳命令通道——
   * 叠加层是独立文档，没有 `baoBrowser`。
   *
   * 必须带 `promptId`：主进程据此判定迟到回答（提示已被新候选替换时丢弃这次回答）。
   * 失败不回滚 UI——主进程的投影是唯一真相，下一次 `bubble-opened` 会纠正。
   */
  const bridge = window.baoOverlay
  if (!bridge) return
  void bridge.closePasswordBubble(props.promptId, decision === 'save')
}
</script>

<template>
  <section class="bubble password-bubble" role="alertdialog" aria-labelledby="pw-title">
    <header class="bubble-head">
      <ShellIcon name="lock" />
      <h2 id="pw-title">{{ title }}</h2>
      <button
        type="button"
        class="bubble-close"
        :title="t('不保存')"
        :aria-label="t('不保存')"
        @click="answer('dismiss')"
      >×</button>
    </header>
    <div class="bubble-body">
      <p class="password-site">{{ host }}</p>
      <p class="password-account">{{ account }}</p>
    </div>
    <footer class="bubble-foot">
      <button type="button" class="action action--primary" :disabled="busy" @click="answer('save')">
        {{ action === 'update' ? t('更新') : t('保存') }}
      </button>
    </footer>
  </section>
</template>

<style scoped>
.password-bubble {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.password-site {
  margin: 0;
  font-weight: 600;
}

.password-account {
  margin: 0;
  opacity: 0.8;
}
</style>
