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

/* ---- 查看门禁（P3） ---- */
/** 正在查看的那一条（非 undefined 时展示验证/明文区域）。 */
const viewing = ref<string | undefined>()
/** 用户输入的查看密码。**只在内存里，不落任何地方。** */
const viewPassword = ref('')
/** 验证通过后拿到的明文（离开这一条就清掉）。 */
const revealed = ref<{ id: string; password: string } | undefined>()
const gateConfigured = ref(true)
/** 该用哪种方式验证（`hello` = A 档，`password` = C 档）。 */
const gateMethod = ref<'hello' | 'password' | undefined>()
const gateNotice = ref('')
/** 设置查看密码的输入（首次使用）。 */
const newViewPassword = ref('')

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

/* ------------------------------------------------------------------ *
 * 查看门禁（P3）
 * ------------------------------------------------------------------ */

/**
 * 点击「查看」：先问门禁阶段，再决定显示什么。
 *
 * **没有会话豁免**：每次查看都要重新验证。所以这里每次都调 `gateStatus`，
 * 不复用上一次的"已验证"状态——那种状态本身就是漏洞。
 */
async function startView(id: string): Promise<void> {
  const gate = window.baoPasswordsGate
  if (!gate) return
  viewing.value = id
  revealed.value = undefined
  viewPassword.value = ''
  gateNotice.value = ''
  const status = await gate.gateStatus(id)
  gateConfigured.value = status?.configured ?? true
  gateMethod.value = status?.method
  if (status && status.stage !== 'verify') {
    gateNotice.value = stageText(status.stage)
  }
}

function cancelView(): void {
  viewing.value = undefined
  viewPassword.value = ''
  revealed.value = undefined
  gateNotice.value = ''
}

/** 提交查看密码。 */
async function submitView(id: string): Promise<void> {
  const gate = window.baoPasswordsGate
  if (!gate || busy.value) return
  busy.value = true
  gateNotice.value = ''
  try {
    const outcome = await gate.reveal(id, viewPassword.value)
    if (outcome.ok) {
      revealed.value = { id, password: outcome.password }
      viewPassword.value = ''
    } else {
      gateNotice.value = revealText(outcome)
    }
  } finally {
    busy.value = false
  }
}

/**
 * A 档：弹 Windows Hello 验证。
 *
 * 不传 HWND——对话框附着哪个窗口由主进程从 IPC 发送者推断
 * （让渲染层指定窗口句柄等于把"对话框弹到哪"交给页面）。
 */
async function submitHello(id: string): Promise<void> {
  const gate = window.baoPasswordsGate
  if (!gate || busy.value) return
  busy.value = true
  gateNotice.value = ''
  try {
    const outcome = await gate.revealWithHello(id)
    if (outcome.ok) {
      revealed.value = { id, password: outcome.password }
    } else {
      gateNotice.value = revealText(outcome)
    }
  } finally {
    busy.value = false
  }
}

/** 首次设置查看密码。 */
async function setViewPassword(): Promise<void> {
  const gate = window.baoPasswordsGate
  if (!gate || busy.value) return
  busy.value = true
  gateNotice.value = ''
  try {
    const result = await gate.setViewPassword(newViewPassword.value)
    if (result.ok) {
      newViewPassword.value = ''
      gateConfigured.value = true
      gateNotice.value = t('查看密码已设置。')
    } else {
      gateNotice.value = setPasswordText(result.code)
    }
  } finally {
    busy.value = false
  }
}

/** 阶段 → 文案（界面按码取，不解析 message）。 */
function stageText(stage: string): string {
  const map: Record<string, string> = {
    'vault-unavailable': t('密码保险库不可用，暂时无法查看。'),
    'no-entry': t('这条密码已经不存在了。'),
    locked: t('连续验证失败次数过多，已暂时锁定。'),
    'not-configured': t('还没有设置查看密码，请先在下方设置。')
  }
  return map[stage] ?? ''
}

function revealText(outcome: { code: string; remainingAttempts?: number; lockedForMs?: number }): string {
  if (outcome.code === 'locked') {
    const minutes = Math.max(1, Math.round((outcome.lockedForMs ?? 0) / 60000))
    return t('连续失败次数过多，已锁定 {0} 分钟。', String(minutes))
  }
  if (outcome.code === 'denied') {
    const left = outcome.remainingAttempts
    return left === undefined
      ? t('验证未通过。')
      : t('验证未通过，还可以试 {0} 次。', String(left))
  }
  const map: Record<string, string> = {
    'not-configured': t('还没有设置查看密码。'),
    'vault-unavailable': t('密码保险库不可用，暂时无法查看。'),
    'no-entry': t('这条密码已经不存在了。'),
    'decrypt-failed': t('这条密码解不开，数据仍然保留。'),
    cancelled: t('已取消验证。'),
    'backend-unavailable': t('Windows Hello 在这台机器上不可用，请改用查看密码。')
  }
  return map[outcome.code] ?? t('操作失败。')
}

function setPasswordText(code: string): string {
  const map: Record<string, string> = {
    'too-short': t('查看密码至少 6 个字符。'),
    'too-long': t('查看密码最多 128 个字符。'),
    'whitespace-only': t('查看密码不能只有空格。'),
    empty: t('请输入查看密码。')
  }
  return map[code] ?? t('操作失败。')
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
          class="action overlay-button primary"
          :disabled="busy"
          @click="enable"
        >{{ t('启用密码保险库') }}</button>
        <button
          v-if="ready && entries.length"
          type="button"
          class="action overlay-button"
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
          <div class="password-actions">
            <button
              type="button"
              class="action overlay-button"
              :aria-label="t('查看 {0} 的密码', entry.host)"
              @click="startView(entry.id)"
            >{{ t('查看') }}</button>
            <button
              v-if="pendingDelete !== entry.id"
              type="button"
              class="action overlay-button"
              :aria-label="t('删除 {0} 的密码', entry.host)"
              :disabled="busy"
              @click="pendingDelete = entry.id"
            >{{ t('删除') }}</button>
            <template v-else>
              <button type="button" class="action overlay-button danger" :disabled="busy" @click="remove(entry.id)">
                {{ t('确认删除') }}
              </button>
              <button type="button" class="action overlay-button" @click="pendingDelete = undefined">{{ t('取消') }}</button>
            </template>
          </div>
        </li>
      </ul>
      <p v-else class="lead">{{ t('还没有保存任何密码。') }}</p>

      <!-- 查看门禁（P3）：每次查看都要重新验证，无会话豁免 -->
      <div v-if="viewing" class="gate-box" role="group" aria-labelledby="gate-title">
        <h3 id="gate-title">{{ t('查看密码') }}</h3>

        <p v-if="gateNotice" class="gate-notice" role="status">{{ gateNotice }}</p>

        <!-- 已通过验证：显示明文，并提供「隐藏」 -->
        <template v-if="revealed && revealed.id === viewing">
          <div class="gate-secret">
            <code>{{ revealed.password }}</code>
          </div>
          <div class="gate-actions">
            <button type="button" class="action overlay-button" @click="cancelView">{{ t('隐藏') }}</button>
          </div>
        </template>

        <!--
          A 档：Windows Hello。
          用户原话「怎么查看密码还要设置密码？不是直接用 Windows 的 PIN 吗」——
          有 Hello 时就不该让用户另记一个口令。
        -->
        <template v-else-if="gateMethod === 'hello'">
          <p class="section-caption">
            {{ t('用 Windows 验证你的身份（PIN、指纹或人脸）。密码不会离开系统。') }}
          </p>
          <div class="gate-actions">
            <button
              type="button"
              class="action overlay-button primary"
              :disabled="busy"
              @click="submitHello(viewing)"
            >{{ t('用 Windows Hello 验证') }}</button>
            <button type="button" class="action overlay-button" @click="cancelView">{{ t('取消') }}</button>
          </div>
        </template>

        <!-- 还没设置查看密码：先设置 -->
        <template v-else-if="!gateConfigured">
          <p class="section-caption">
            {{ t('查看密码用来在你每次查看已保存的密码时确认是你本人。它不会被保存成明文。') }}
          </p>
          <!--
            提示可以改用 Windows Hello。
            这个分支只在 Hello **不可用**时才到达（`gateMethod === 'hello'` 分支在前面），
            所以这行不会出现在已经能用 Hello 的机器上。
          -->
          <p class="section-caption">
            {{ t('也可以在 Windows 设置 → 账户 → 登录选项 里开启 Hello（PIN、指纹或人脸），之后查看密码就不用再记这个口令。') }}
          </p>
          <input
            v-model="newViewPassword"
            type="password"
            class="overlay-input"
            :placeholder="t('设置查看密码（至少 6 个字符）')"
            autocomplete="new-password"
          >
          <div class="gate-actions">
            <button type="button" class="action overlay-button primary" :disabled="busy" @click="setViewPassword">
              {{ t('设置查看密码') }}
            </button>
            <button type="button" class="action overlay-button" @click="cancelView">{{ t('取消') }}</button>
          </div>
        </template>

        <!-- 正常路径：输入查看密码 -->
        <template v-else>
          <input
            v-model="viewPassword"
            type="password"
            class="overlay-input"
            :placeholder="t('输入查看密码')"
            autocomplete="current-password"
            @keydown.enter="submitView(viewing)"
          >
          <div class="gate-actions">
            <button
              type="button"
              class="action overlay-button primary"
              :disabled="busy || !viewPassword"
              @click="submitView(viewing)"
            >{{ t('确认查看') }}</button>
            <button type="button" class="action overlay-button" @click="cancelView">{{ t('取消') }}</button>
          </div>
        </template>
      </div>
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

.password-actions,
.gate-actions {
  display: flex;
  flex-wrap: wrap;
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
  color: var(--text-secondary);
}

.gate-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--stroke-divider);
  border-radius: var(--radius-control);
}

.gate-box h3 {
  margin: 0;
  font-size: inherit;
}

.gate-notice {
  margin: 0;
}

.gate-secret code {
  display: block;
  padding: 8px;
  border-radius: var(--radius-control);
  background: var(--surface-page);
  /* 等宽字体：密码里 l/1/I 要能分清 */
  font-family: ui-monospace, 'Cascadia Mono', Consolas, monospace;
  word-break: break-all;
}
</style>
