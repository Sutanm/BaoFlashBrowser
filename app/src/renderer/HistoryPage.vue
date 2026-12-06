<script setup lang="ts">
import { HISTORY_CONFIRM_CLEAR_HASH } from '../shared/history'
import HistoryPanel from './HistoryPanel.vue'

const url = new URL(window.location.href)
const confirmOnOpen = url.hash === HISTORY_CONFIRM_CLEAR_HASH
if (confirmOnOpen) {
  // 只消费一次，刷新或前进/后退时不重复打开确认框。
  url.hash = ''
  window.history.replaceState(window.history.state, '', url.href)
}
</script>

<template><main><HistoryPanel mode="page" :confirm-on-open="confirmOnOpen" /></main></template>

<style>
html, body, #app { margin: 0; min-height: 100%; }
body { background: var(--surface-page); font-family: "Segoe UI Variable", "Microsoft YaHei UI", sans-serif; }
</style>
