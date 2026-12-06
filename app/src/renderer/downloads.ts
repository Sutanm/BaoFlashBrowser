import { createApp } from 'vue'
import './tokens.css'
import DownloadsPanel from './DownloadsPanel.vue'
import { readInternalBootstrap } from '../shared/internal-bootstrap'
import { applyShellTheme, initialShellTheme } from './theme'

applyShellTheme(readInternalBootstrap()?.theme ?? initialShellTheme())
createApp(DownloadsPanel, { mode: 'page' }).mount('#app')
