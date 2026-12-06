import type { Locale } from './settings'
import { isPermanentRoot } from './bookmarks'
import type { BookmarkNode } from './bookmarks'
import english from './locales/en-US.json'

type Parameter = string | number | undefined
const messages: Readonly<Record<string, string>> = english

export function translate(locale: Locale, source: string, ...parameters: Parameter[]): string {
  const message = locale === 'en-US' && Object.hasOwn(messages, source) ? messages[source] : source
  return parameters.length ? message.replace(/\{(\d+)\}/g, (placeholder, index: string) =>
    Number(index) < parameters.length ? String(parameters[Number(index)] ?? '') : placeholder) : message
}

export function localizeBookmarkRoots(locale: Locale, nodes: BookmarkNode[]): BookmarkNode[] {
  return locale === 'zh-CN' ? nodes : nodes.map((node) => isPermanentRoot(node.id)
    ? { ...node, title: translate(locale, node.title) }
    : node)
}
