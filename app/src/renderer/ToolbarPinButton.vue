<script setup lang="ts">
import { t } from './locale'
import { computed, ref } from 'vue'
import ShellIcon from './ShellIcon.vue'
import { useBrowserStore } from './stores/browser'

const props = defineProps<{ view: 'downloads' | 'history' }>()
const emit = defineEmits<{ failure: [message: string] }>()
const store = useBrowserStore()
const busy = ref(false)
const pinned = computed(() => props.view === 'downloads'
  ? store.snapshot?.settings.downloadsToolbarPinned === true
  : store.snapshot?.settings.historyToolbarPinned === true)

async function togglePin(): Promise<void> {
  if (busy.value || !store.snapshot) return
  busy.value = true
  try {
    const key = props.view === 'downloads' ? 'toolbar.downloads-pinned' : 'toolbar.history-pinned'
    if (!await store.run({ type: 'set-setting', key, value: !pinned.value })) {
      emit('failure', store.message || t('无法保存工具栏固定设置。'))
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <button type="button" class="overlay-icon-button toolbar-pin"
    :aria-label="t('固定到工具栏')" :title="pinned ? t('从工具栏取消固定') : t('固定到工具栏')"
    :aria-pressed="pinned" :disabled="!store.snapshot" :aria-busy="busy" @click="togglePin">
    <ShellIcon :name="pinned ? 'pin-filled' : 'pin'" />
  </button>
</template>
