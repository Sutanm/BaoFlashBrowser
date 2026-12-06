<script setup lang="ts">
import { t } from './locale'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import ShellIcon from './ShellIcon.vue'
import { useBrowserStore } from './stores/browser'
import './overlay-panel.css'

const store = useBrowserStore()
const input = ref<HTMLInputElement>()
const query = ref('')
const selection = ref(0)
const tabs = computed(() => {
  const terms = query.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return (store.snapshot?.tabs ?? []).filter((tab) => {
    const text = (tab.title + ' ' + tab.address).toLocaleLowerCase()
    return terms.every((term) => text.includes(term))
  })
})

onMounted(() => input.value?.focus())
watch(query, () => { selection.value = 0 })
watch(() => tabs.value.length, (length) => {
  selection.value = Math.min(selection.value, Math.max(0, length - 1))
  void window.baoOverlay.resizeQuick(Math.min(400, Math.max(84, 50 + length * 38)), 'tab-search')
}, { immediate: true, flush: 'post' })

async function activate(id: number): Promise<void> {
  if (await store.run({ type: 'select', id })) await window.baoOverlay.closeQuick(false)
}

function siteLabel(address: string): string {
  const url = URL.parse(address)
  return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.host : address
}

function keydown(event: KeyboardEvent): void {
  if (event.isComposing || !tabs.value.length) return
  if (event.key === 'Enter') {
    event.preventDefault()
    const tab = tabs.value[selection.value] ?? tabs.value[0]
    void activate(tab.id)
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const step = event.key === 'ArrowDown' ? 1 : -1
    selection.value = (selection.value + step + tabs.value.length) % tabs.value.length
    void nextTick(() => document.getElementById('tab-search-' + tabs.value[selection.value]?.id)?.scrollIntoView({ block: 'nearest' }))
  }
}
</script>

<template>
  <div class="search-frame">
    <section class="overlay-card overlay-menu quick search-card" role="dialog" :aria-label="t('搜索标签页')">
      <label class="search-field">
        <ShellIcon name="search" />
        <input ref="input" v-model="query" type="search" role="combobox" :aria-label="t('搜索标签页')"
          aria-expanded="true" aria-controls="tab-search-results" autocomplete="off" :placeholder="t('输入标题或网址')"
          :aria-activedescendant="tabs[selection] ? 'tab-search-' + tabs[selection].id : undefined" @keydown="keydown">
      </label>
      <ul id="tab-search-results" class="search-results" role="listbox" :aria-label="t('已打开的标签页')">
        <li v-for="(tab, index) in tabs" :id="'tab-search-' + tab.id" :key="tab.id" role="option"
          :aria-selected="index === selection" class="search-result" @click="activate(tab.id)">
          <img v-if="tab.favicon" :src="tab.favicon" alt="">
          <ShellIcon v-else name="page" />
          <span class="search-label">
            <strong>{{ tab.title || tab.address || t('新标签页') }}</strong>
            <span v-if="tab.address" class="overlay-meta" :title="tab.address">{{ siteLabel(tab.address) }}</span>
          </span>
        </li>
      </ul>
      <p v-if="!tabs.length" class="overlay-empty">{{ t('没有匹配的标签页') }}</p>
    </section>
  </div>
</template>

<style scoped>
.search-frame { box-sizing: border-box; height: 100vh; padding: 0 var(--overlay-gutter-x) var(--overlay-gutter-bottom); }
.search-card { display: flex; flex-direction: column; }
.search-field {
  display: flex; align-items: center; gap: 8px; margin: 4px; padding: 4px 8px;
  border-radius: var(--radius-control); background: var(--surface-hover);
}
.search-field:focus-within { box-shadow: inset 0 0 0 1px var(--accent); }
input { flex: 1; min-width: 0; height: 26px; border: none; outline: none; background: transparent; color: inherit; font: inherit; }
.search-results { margin: 0; padding: 0; list-style: none; overflow-y: auto; }
.search-result {
  display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 4px 8px;
  border-radius: var(--radius-control); cursor: pointer;
}
.search-result:hover, .search-result[aria-selected='true'] { background: var(--surface-hover); }
.search-result img, .search-result svg { flex: none; width: 16px; height: 16px; }
.search-label { display: grid; min-width: 0; }
.search-label > * { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
</style>
