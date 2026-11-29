import { createApp } from 'vue'
import './tokens.css'
import HistoryPage from './HistoryPage.vue'
import { readInternalBootstrap } from '../shared/internal-bootstrap'
import { applyShellTheme, initialShellTheme } from './theme'

const bootstrap = readInternalBootstrap()
applyShellTheme(bootstrap?.theme ?? initialShellTheme())
createApp(HistoryPage).mount('#app')
