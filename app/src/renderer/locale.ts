import { ref } from 'vue'
import { isLocale } from '../shared/settings'
import type { Locale } from '../shared/settings'
import { translate } from '../shared/i18n'

const initialLanguage = document.documentElement.lang
const originalTitle = document.title
export const uiLocale = ref<Locale>(isLocale(initialLanguage) ? initialLanguage : 'zh-CN')

export function setUiLocale(value: Locale): void {
  uiLocale.value = value
  document.documentElement.lang = value
  if (window.baoLocale) document.title = translate(value, originalTitle)
}

export function t(message: string, ...parameters: Array<string | number | undefined>): string {
  return translate(uiLocale.value, message, ...parameters)
}

setUiLocale(uiLocale.value)
const unsubscribe = window.baoLocale?.subscribe(setUiLocale)
if (unsubscribe) window.addEventListener('pagehide', unsubscribe, { once: true })
