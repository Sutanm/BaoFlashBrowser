export const TAB_GROUP_COLORS = {
  purple: { label: '紫色', value: '#9278dd' },
  blue: { label: '蓝色', value: '#548fd3' },
  green: { label: '绿色', value: '#4d9d72' },
  orange: { label: '橙色', value: '#cf823d' },
  pink: { label: '粉色', value: '#c16e9b' },
  gray: { label: '灰色', value: '#85858b' }
} as const

export type TabGroupColor = keyof typeof TAB_GROUP_COLORS

export interface TabGroup {
  id: string
  name: string
  color: TabGroupColor
  collapsed: boolean
}

export function isTabGroupColor(value: unknown): value is TabGroupColor {
  return typeof value === 'string' && Object.hasOwn(TAB_GROUP_COLORS, value)
}

export function sanitizeTabGroup(value: unknown): TabGroup | undefined {
  if (!value || typeof value !== 'object') return
  const { id, name, color, collapsed } = value as Partial<TabGroup>
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id) || !isTabGroupColor(color)) return
  return { id, name: tabGroupName(name), color, collapsed: collapsed === true }
}

export function tabGroupName(name: unknown): string {
  return typeof name === 'string' ? name.trim().slice(0, 40) : ''
}
