import { contextBridge, ipcRenderer, webFrame } from 'electron'

const popupStyle = `
  html { background: var(--fill-0-5); overflow: hidden auto; }
  body { max-width: 100%; overflow: visible; }
  html::after {
    content: ''; position: fixed; inset: 0; z-index: 10001;
    border: 1px solid var(--fill-3); border-radius: 8px; pointer-events: none;
  }
  .page-popup:has(> .settings) > .failure-reason { display: none; }
  footer a[href] { cursor: pointer; }
`

interface Config {
  locale: string
  popup: boolean
  messages: Record<string, { message: string; placeholders?: Record<string, { content: string }> }>
}

if (process.isMainFrame && location.protocol === 'chrome-extension:') {
  const config = ipcRenderer.sendSync('extensions:view-config')
  if (config) {
    contextBridge.exposeInMainWorld('__baoExtensionView', {
      open: (command: string, data: unknown) => ipcRenderer.invoke('extensions:view-open', command, data),
      close: () => ipcRenderer.send('extensions:view-close')
    })
    contextBridge.executeInMainWorld({
      func: ({ locale, messages, popup }: Config) => {
        const root = globalThis as typeof globalThis & {
          chrome: {
            i18n: { getMessage(key: string, substitutions?: string | string[]): string; getUILanguage(): string }
            runtime: { sendMessage(...args: unknown[]): unknown; getManifest(): { name: string; description?: string } }
          }
          __baoExtensionView: { open(command: string, data: unknown): Promise<unknown>; close(): void }
        }
        const { chrome, __baoExtensionView: host } = root
        const getMessage = chrome.i18n.getMessage.bind(chrome.i18n)
        chrome.i18n.getUILanguage = () => locale
        chrome.i18n.getMessage = (key, substitutions) => {
          if (key === '@@ui_locale') return locale.replace('-', '_')
          const entry = Object.hasOwn(messages, key) ? messages[key] : undefined
          if (!entry) return getMessage(key, substitutions)
          const values = typeof substitutions === 'string' ? [substitutions] : substitutions ?? []
          const substitute = (value: string) => value.replace(/\$([1-9])/g, (_, index) => values[Number(index) - 1] ?? '')
          return entry.message.replace(/\$\$|\$([1-9])|\$([\w]+)\$/g, (match, index, name) => {
            if (match === '$$') return '$'
            if (index) return values[Number(index) - 1] ?? ''
            const placeholder = Object.entries(entry.placeholders ?? {})
              .find(([key]) => key.toLowerCase() === name.toLowerCase())
            return placeholder ? substitute(placeholder[1].content) : match
          })
        }
        const getManifest = chrome.runtime.getManifest.bind(chrome.runtime)
        chrome.runtime.getManifest = () => ({
          ...getManifest(),
          name: chrome.i18n.getMessage('extName'),
          description: chrome.i18n.getMessage('extDescription')
        })
        window.addEventListener('DOMContentLoaded', () => {
          document.title = chrome.i18n.getMessage('extName')
        }, { once: true })
        const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime)
        chrome.runtime.sendMessage = (...args) => {
          const message = args[0] as { cmd?: string; data?: unknown } | undefined
          if (!message?.cmd || !['OpenDashboard', 'OpenEditor', 'TabOpen'].includes(message.cmd)) return sendMessage(...args)
          const result = host.open(message.cmd, message.data)
          const callback = args.find(arg => typeof arg === 'function') as ((value: unknown) => void) | undefined
          if (callback) { void result.then(callback); return }
          return result
        }
        if (popup) {
          window.close = () => host.close()
          const routeClick = (event: MouseEvent) => {
            if (event.button > 1 || !(event.target instanceof Element)) return
            const link = event.target.closest<HTMLAnchorElement>('a[href]')
            const message = event.target.closest('.menu-area[data-message]')?.getAttribute('data-message')
            const menuItem = event.target.closest('.extras-menu > div[tabindex="0"]')
            const dashboard = chrome.i18n.getMessage('menuDashboard')
            const settings = chrome.i18n.getMessage('labelSettings')
            const editor = chrome.i18n.getMessage('menuNewScript')
            let command: string
            let data: unknown = null
            if (link && ['http:', 'https:'].includes(link.protocol)) {
              command = 'TabOpen'
              data = { url: link.href }
            } else if ((dashboard && message?.startsWith(dashboard + '\n')) ||
                       (settings && menuItem?.textContent?.trim() === settings)) {
              command = 'OpenDashboard'
            } else if (editor && message === editor) {
              command = 'OpenEditor'
            } else return
            event.preventDefault()
            event.stopImmediatePropagation()
            void host.open(command, data)
          }
          window.addEventListener('click', routeClick, true)
          window.addEventListener('auxclick', routeClick, true)
          const localizePageNotice = () => {
            const notice = document.querySelector('.page-popup.noninjectable > .failure-reason > span')
            const text = chrome.i18n.getMessage('failureReasonNoninjectable')
            if (notice && text && notice.textContent !== text) notice.textContent = text
          }
          window.addEventListener('DOMContentLoaded', () => {
            new MutationObserver(localizePageNotice).observe(document.body, {
              childList: true, characterData: true, subtree: true
            })
            localizePageNotice()
          }, { once: true })
        }
      },
      args: [config as Config]
    })
    if (config.popup) {
      webFrame.insertCSS(popupStyle)
      window.addEventListener('DOMContentLoaded', () => {
        let lastWidth = 0
        let lastHeight = 0
        const report = () => {
          const { body } = document
          const width = Math.ceil(Number.parseFloat(body.style.width) || 320)
          const rect = body.getBoundingClientRect()
          let bottom = rect.bottom
          for (const menu of body.querySelectorAll('.extras-menu')) {
            const bounds = menu.getBoundingClientRect()
            if (bounds.height) bottom = Math.max(bottom, bounds.bottom + 8)
          }
          const height = Math.ceil(Math.max(rect.height, bottom - rect.top))
          if (width > 0 && height > 0 && (width !== lastWidth || height !== lastHeight)) {
            lastWidth = width
            lastHeight = height
            ipcRenderer.send('extensions:view-size', width, height)
          }
        }
        new ResizeObserver(report).observe(document.body)
        new MutationObserver(report).observe(document.body, {
          attributes: true, childList: true, subtree: true
        })
        report()
      }, { once: true })
    }
  }
}
