import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('UI language', () => {
  it('uses the system language only until a preference has been saved', async () => {
    const storage = new Map<string, string>()
    const send = vi.fn()
    vi.stubGlobal('navigator', { language: 'zh-CN' })
    vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) })
    vi.stubGlobal('document', { documentElement: { lang: '' } })
    vi.stubGlobal('window', { api: { setLanguage: send } })
    const ui = await import('./i18n')
    expect(ui.t('Video + VBO')).toBe('视频与 VBO')
    expect(ui.t('track-01.vbo')).toBe('track-01.vbo')
    expect(ui.translatedError(new Error("Error invoking remote method 'telemetry:pick-vbo': Error: VBO file exceeds 128 MB.")))
      .toBe('VBO 文件超过 128 MB。')
    ui.setLanguage('en')
    expect(document.documentElement.lang).toBe('en')
    expect(send).toHaveBeenCalledWith('en')
    vi.resetModules()
    const reloaded = await import('./i18n')
    expect(reloaded.t('Sources')).toBe('Sources')
  })

  it('keeps switching when storage is unavailable', async () => {
    const ui = await import('./i18n')
    ui.setLanguage('zh-CN')
    expect(ui.t('Sources')).toBe('数据源')
    ui.setLanguage('en')
    expect(ui.t('Sources')).toBe('Sources')
  })
})
