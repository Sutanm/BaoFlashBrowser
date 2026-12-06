<script setup lang="ts">
import { t } from './locale'
import { computed, onMounted, ref, watch } from 'vue'
import { TAB_GROUP_COLORS } from '../shared/tab-groups'
import type { TabGroupColor } from '../shared/tab-groups'
import { useBrowserStore } from './stores/browser'
import './overlay-panel.css'

const props = defineProps<{ groupId: string }>()
const store = useBrowserStore()
const group = computed(() => store.snapshot?.tabs.find((tab) => tab.group?.id === props.groupId)?.group)
const nameField = ref<HTMLInputElement>()
const name = ref('')
const color = ref<TabGroupColor>('purple')

watch(group, (value, previous) => {
  if (!value || previous) return
  name.value = value.name
  color.value = value.color
}, { immediate: true })

onMounted(() => {
  nameField.value?.focus()
  nameField.value?.select()
})

async function save(): Promise<void> {
  if (await store.run({ type: 'edit-tab-group', groupId: props.groupId, name: name.value, color: color.value })) {
    await window.baoOverlay.closeQuick(true)
  }
}

async function ungroup(): Promise<void> {
  if (await store.run({ type: 'ungroup-tabs', groupId: props.groupId })) await window.baoOverlay.closeQuick(false)
}
</script>

<template>
  <div class="group-frame">
    <form class="overlay-card overlay-menu quick group-card" role="dialog" :aria-label="t('标签分组')" @submit.prevent="save">
      <label class="group-name">
        <span>{{ t('组名') }}</span>
        <input ref="nameField" v-model="name" class="overlay-input" maxlength="40" :placeholder="t('未命名组')">
      </label>
      <div class="group-colors" role="group" :aria-label="t('组颜色')">
        <button v-for="(swatch, key) in TAB_GROUP_COLORS" :key="key" type="button" :aria-label="t(swatch.label)"
          :aria-pressed="color === key" :style="{ '--swatch': swatch.value }" @click="color = key" />
      </div>
      <div class="group-actions">
        <button type="button" class="overlay-button" @click="ungroup">{{ t('解散组') }}</button>
        <button type="submit" class="overlay-button primary" :disabled="!group">{{ t('保存') }}</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.group-frame { box-sizing: border-box; height: 100vh; padding: 0 var(--overlay-gutter-x) var(--overlay-gutter-bottom); }
.group-card { padding: 10px; }
.group-name { display: grid; gap: 4px; }
.group-name input { width: 100%; color: inherit; }
.group-colors, .group-actions { display: flex; gap: 6px; margin-top: 10px; }
.group-colors button { width: 24px; height: 24px; border-radius: 50%; background: var(--swatch); border: 3px solid var(--surface-toolbar); }
.group-colors button[aria-pressed='true'], .group-colors button:focus-visible { outline: 1px solid var(--text-primary); background: var(--swatch); }
.group-actions { justify-content: space-between; }
</style>
