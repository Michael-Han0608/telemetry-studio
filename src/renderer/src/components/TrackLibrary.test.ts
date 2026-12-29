import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import TrackLibrary from './TrackLibrary'

vi.mock('../i18n', () => ({ t: (key: string) => key, useLanguage: () => 'en' }))
vi.mock('../store/projectStore', () => ({
  useProjectStore: (select: (state: unknown) => unknown) => select({ imported: { clips: [], telemetry: { samples: [] } } })
}))

it('keeps the note editor host rendered on a failed track read and only queries history with a readable library', () => {
  const readTrackLibrary = vi.fn().mockReturnValueOnce(null).mockReturnValue({ raw: null })
  const readBests = vi.fn(() => null)
  vi.stubGlobal('window', { api: { readTrackLibrary, readBests } })
  vi.stubGlobal('localStorage', { getItem: () => null })
  try {
    const render = () => renderToStaticMarkup(createElement(TrackLibrary, { model: null }))
    const failed = render()
    expect(failed).toContain('The track library cannot be read.')
    expect(failed).toContain('Personal bests unavailable.')
    expect(readBests).not.toHaveBeenCalled()
    // A successful read of an empty library is distinct from an unavailable one.
    expect(render()).not.toContain('The track library cannot be read.')
    expect(readBests).toHaveBeenCalledExactlyOnceWith([], null, undefined)
  } finally { vi.unstubAllGlobals() }
})
