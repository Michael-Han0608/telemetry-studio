import { useSyncExternalStore } from 'react'
import { zhCN } from './zhCN'

type Language = 'en' | 'zh-CN'
const key = 'telemetry-studio.language'
const listeners = new Set<() => void>()
function initial(): Language {
  try {
    const saved = localStorage.getItem(key)
    if (saved === 'en' || saved === 'zh-CN') return saved
    if (navigator.language.toLowerCase().startsWith('zh')) return 'zh-CN'
  } catch { /* No persisted preferences in non-browser tests. */ }
  return 'en'
}
let current = initial()

export function setLanguage(lang: Language): void {
  const changed = current !== lang
  current = lang
  if (typeof document !== 'undefined') {
    document.documentElement.lang = current
    try { localStorage.setItem(key, current) } catch { /* Still switch for this session. */ }
    window.api?.setLanguage?.(lang)
  }
  if (changed) listeners.forEach(refresh => refresh())
}

function subscribe(refresh: () => void): () => void {
  listeners.add(refresh)
  return () => { listeners.delete(refresh) }
}

export function useLanguage(): Language {
  return useSyncExternalStore(subscribe, () => current)
}
export function t(key: string): string {
  return current === 'zh-CN' && Object.hasOwn(zhCN, key) ? zhCN[key] : key
}

export function translatedError(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  if (message.startsWith('Source video not found:')) return t('Source video not found') + message.slice(22)
  if (current === 'zh-CN' && message.includes('ENOSPC')) return '磁盘空间不足，请腾出空间后重试。'
  return t(message)
}
