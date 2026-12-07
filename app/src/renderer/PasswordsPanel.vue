<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { t, uiLocale } from './locale'
import type { PasswordEntryView, PasswordOpResult, PasswordStatusView } from '../shared/password-ui'

/**
 * 密码管理面板（P 系列 P2-UI）。
 *
 * 只通过 `window.baoPasswords` 与主进程通信——那个桥**只在 `bao://settings` 里存在**
 * （内部页会话 + 主帧 + 文档 URL 三条件校验，见 `main/password-ipc.ts`）。
 *
 * ## 为什么「启用」是唯一会写密钥的动作
 *
 * 启动期只 `loadKey()`、不建库。建库 = 生成 DEK + 写密钥文件，
 * 等于"用户同意把密码存到磁盘"。这个同意必须由用户在这里显式点一下，
 * 不能在启动时静默完成。
 *
 * ## 为什么 `blocked` 不给启用按钮
 *
 * `blocked` 意味着**旧密钥还在、只是解不开**。此时建新库会生成一把新密钥，
 * 旧条目从此**永久孤立**（虽然密文还在，但再也找不到能解开它的钥匙）。
 * 这是"读路径零破坏"那条铁律在 UI 层的对应约束。
 */

const status = ref<PasswordStatusView | undefined>()
const entries = ref<PasswordEntryView[]>([])
const notice = ref('')
const busy = ref(false)
const pendingDelete = ref<string | undefined>()

const ready = computed(() => status.value?.initialized === true)

const dateFormat = computed(
  () => new Intl.DateTimeFormat(uiLocale.value, { dateStyle: 'medium' })
)

/** 空用户名是合法状态（站点可能只有密码框），界面上要显式说明，不能留空。 */
function usernameLabel(entry: PasswordEntryView): string {
  return entry.username || t('（无账号名）')
}

function showNotice(result: PasswordOpResult): boolean {
  if (result.ok) return true
  const map: Record<string, string> = {
    'forbidden-sender': t('当前页面无权管理密码。'),
    'not-initialized': t('密码保险库尚未启用。'),
    blocked: t('保险库无法解开，已保存的数据仍然保留。'),
    unavailable: t('这台机器没有可用的系统密钥服务。'),
    'storage-unavailable': t('存储不可用，本次修改没有保存。'),
    'save-failed': t('写入失败，请稍后再试。'),
    'unknown-entry': t('这条密码已经不存在了。')
  }
  notice.value = map[result.code] ?? t('操作失败。')
  return false
}

async function refresh(): Promise<void> {
  const bridge = window.baoPasswords
  if (!bridge) return
  status.value = (await bridge.status()) ?? undefined
  entries.value = ready.value ? await bridge.list() : []
}

async function enable(): Promise<void> {
  const bridge = window.baoPasswords
  if (!bridge || busy.value) return
  busy.value = true
  notice.value = ''
  try {
    if (showNotice(await bridge.enable())) notice.value = t('密码保险库已启用。')
    await refresh()
  } finally {
    busy.value = false
  }
}

async function remove(id: string): Promise<void> {
  const bridge = window.baoPasswords
  if (!bridge || busy.value) return
  busy.value = true
  notice.value = ''
  try {
    showNotice(await bridge.remove(id))
    await refresh()
  } finally {
    busy.value = false
    pendingDelete.value = undefined
  }
}

/**
 * 「清空全部密码」= `clearEntries`，**不删密钥**。
 *
 * 与「重建保险库」是两件事：清空后保险库仍然可用，只是没有条目；
 * 重建会换新密钥，旧密文永久解不开。界面上只提供前者——
 * 后者是不可逆操作，应当有独立的确认词流程（P3）。
 */
async function clearAll(): Promise<void> {
  const bridge = window.baoPasswords
  if (!bridge || busy.value) return
  busy.value = true
  notice.value = ''
  try {
    if (showNotice(await bridge.clear())) notice.value = t('已清空全部密码。')
    await refresh()
  } finally {
    busy.value = false
  }
}

onMounted(() => { void refresh() })
</script>

<template>
  <div class="setting-card password-card">
    <!-- 状态区 -->
    <div class="password-status">
      <p class="lead" role="status">{{ status?.text ?? t('正在读取密码保险库状态…') }}</p>
      <p v-if="status && !status.initialized && status.canEnable" class="section-caption">
        {{ t('启用后会在这台机器上创建一把由系统保管的密钥，用来加密保存的密码。') }}
      </p>
      <div class="password-actions">
        <button
          v-if="status?.canEnable"
          type="button"
          class="action action--primary"
          :disabled="busy"
          @click="enable"
        >{{ t('启用密码保险库') }}</button>
        <button
          v-if="ready && entries.length"
          type="button"
          class="action"
          :disabled="busy"
          @click="clearAll"
        >{{ t('清空全部密码') }}</button>
      </div>
    </div>

    <p v-if="notice" class="password-notice" role="status">{{ notice }}</p>

    <!-- 条目列表 -->
    <template v-if="ready">
      <ul v-if="entries.length" class="rule-list password-list">
        <li v-for="entry in entries" :key="entry.id" class="select-row password-row">
          <span class="password-host" :title="entry.host">{{ entry.host }}</span>
          <span class="password-user" :title="usernameLabel(entry)">{{ usernameLabel(entry) }}</span>
          <span class="password-date">{{ dateFormat.format(entry.updatedAt) }}</span>
          <button
            v-if="pendingDelete !== entry.id"
            type="button"
            class="action"
            :aria-label="t('删除 {0} 的密码', entry.host)"
            :disabled="busy"
            @click="pendingDelete = entry.id"
          >{{ t('删除') }}</button>
          <template v-else>
            <button type="button" class="action action--danger" :disabled="busy" @click="remove(entry.id)">
              {{ t('确认删除') }}
            </button>
            <button type="button" class="action" @click="pendingDelete = undefined">{{ t('取消') }}</button>
          </template>
        </li>
      </ul>
      <p v-else class="lead">{{ t('还没有保存任何密码。') }}</p>
    </template>
  </div>
</template>

<style scoped>
.password-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.password-status {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.password-actions {
  display: flex;
  gap: 8px;
}

.password-notice {
  margin: 0;
}

.password-list {
  margin: 0;
}

/* 四列：站点 / 账号 / 更新时间 / 操作。站点与账号都可能很长，所以都要能截断。 */
.password-row {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) auto auto;
  gap: 8px;
  align-items: center;
}

.password-host,
.password-user {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.password-date {
  white-space: nowrap;
  opacity: 0.72;
}
</style>
