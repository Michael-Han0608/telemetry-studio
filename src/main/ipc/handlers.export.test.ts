import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { EventEmitter } from 'node:events'
import { buildImportResult } from '../video/clipImport'
import { orderAndValidateGoProClipPaths } from '../video/goproClipOrder'
import type { MotionSegment, ProjectPayload } from '../../shared/types'
import type { OverlayExportRequest } from '../../shared/export/overlayExport'
import { createGpsTrackWidget, createSectorTimerWidget } from '../../shared/widgets/defaults'
import { ExportCancelledError } from '../export/exportCancellation'
import type { RunExportOptions } from '../export/runExport'

const mocks = vi.hoisted(() => ({ handle: vi.fn(), save: vi.fn(), run: vi.fn(), send: vi.fn(), analyze: vi.fn() }))
vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    constructor(_path: string, options: {workerData: unknown}) {
      super()
      queueMicrotask(() => {
        try { this.emit('message', mocks.analyze(options.workerData)) }
        catch (error) { this.emit('error', error) }
      })
    }
  }
}))
vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle, on: vi.fn() }, dialog: { showSaveDialog: mocks.save },
  BrowserWindow: { getFocusedWindow: () => null }, app: {}
}))
vi.mock('../video/previewProxy', () => ({ ensurePreviewProxy: vi.fn() }))
vi.mock('../telemetry/motionWorker?modulePath', () => ({ default: 'motionWorker.js' }))
vi.mock('../video/clipImport', () => ({ probeAndParseClip: vi.fn(), buildImportResult: vi.fn(), sliceClipTelemetry: vi.fn() }))
vi.mock('../video/goproClipOrder', () => ({ orderAndValidateGoProClipPaths: vi.fn() }))
vi.mock('../project/persistence', () => ({ loadProjectFromFile: vi.fn(), saveProjectToFile: vi.fn() }))
vi.mock('../project/layoutPresets', () => ({ listLayoutPresets: vi.fn(), saveLayoutPreset: vi.fn(), deleteLayoutPreset: vi.fn(), defaultLayoutPresetsFilePath: vi.fn() }))
vi.mock('../project/autosave', () => ({ autosaveProjectPath: vi.fn(), hasAutosave: vi.fn(), clearAutosave: vi.fn() }))
vi.mock('../project/recentProjects', () => ({ listRecentProjects: vi.fn(), addRecentProject: vi.fn(), removeRecentProject: vi.fn(), defaultRecentProjectsFilePath: vi.fn() }))
vi.mock('../app/changelog', () => ({ defaultChangelogPath: vi.fn(), readChangelog: vi.fn() }))
vi.mock('../app/updateCheck', () => ({ checkForUpdate: vi.fn() }))
vi.mock('../app/updater', () => ({ SUPPORTS_IN_APP_UPDATE: false, startUpdate: vi.fn(), quitAndInstallUpdate: vi.fn() }))
vi.mock('../app/systemFonts', () => ({ listSystemFonts: vi.fn() }))
vi.mock('../export/runExport', async () => ({
  runExport: mocks.run,
  ExportCancelledError: (await import('../export/exportCancellation')).ExportCancelledError,
  InsufficientDiskSpaceError: (await import('../export/exportDiskSpace')).InsufficientDiskSpaceError
}))

import { registerIpcHandlers } from './handlers'

function payload(): ProjectPayload {
  return {
    imported: {
      clips: [{ startOffsetMs: 0, video: {
        path: 'camera.mp4', fileName: 'camera.mp4', width: 2704, height: 1520,
        fps: 50, durationMs: 1000, codec: 'h264', pixFmt: 'yuv420p', hasAudio: true, lrvPath: null
      } }],
      telemetry: { deviceName: 'test', gpsStream: 'GPS5', videoDurationMs: 1000, samples: [], accel: [], gyro: [], gravity: [] }
    },
    widgets: [createGpsTrackWidget(), createSectorTimerWidget()],
    startFinish: null, startFinishRadiusM: 15, crossingAdjustmentsMs: {}, ignoredCrossings: {},
    trimStartMs: 200, trimEndMs: 800, defaultFontFamily: 'formula1'
  }
}

function handler(channel: string): (...args: unknown[]) => Promise<unknown> {
  return mocks.handle.mock.calls.find(call => call[0] === channel)![1]
}
const event = { sender: { send: mocks.send } } as unknown as IpcMainInvokeEvent

beforeEach(() => {
  vi.resetAllMocks()
  mocks.save.mockResolvedValue({ canceled: false, filePath: 'overlay.mov' })
  mocks.run.mockResolvedValue(undefined)
  registerIpcHandlers()
})

describe('motion on chapter append', () => {
  function prepare(mode: 'auto' | 'vqf') {
    const existing = payload().imported
    const segment = (startMs: number): MotionSegment => ({ method: 'vqf', startMs, endMs: startMs + 100,
      lateralCorrelation: 0.8, longitudinalCorrelation: 0.9, restSeconds: 0, lagMs: 0, hz: 100,
      up: [0,0,1], forward: [1,0,0], points: [startMs, startMs + 100].map(cts => ({ cts, lateralG: 1, longitudinalG: 0 })) })
    const archive = { startMs: 0, durationMs: 1000, accel: '', gyro: '', cori: '' }
    existing.telemetry.imuArchive = [archive]
    existing.telemetry.motion = { mode, segments: [segment(100)] }
    const combined = payload().imported
    combined.clips.push({ ...combined.clips[0], startOffsetMs: 1000 })
    combined.telemetry.videoDurationMs = 2000
    combined.telemetry.imuArchive = [archive, { ...archive, startMs: 1000 }]
    vi.mocked(orderAndValidateGoProClipPaths).mockImplementation(paths => paths)
    vi.mocked(buildImportResult).mockReturnValue(combined)
    mocks.analyze.mockReturnValue({ mode, segments: [segment(1100)] })
    return { existing, combined, append: () => handler('video:add-clips')(event, existing, ['next.mp4']) }
  }
  it.each(['auto', 'vqf'] as const)('retains old %s readings and waits for new chapters', async mode => {
    const { append, existing, combined } = prepare(mode)
    await append()
    expect(mocks.analyze).toHaveBeenCalledWith(expect.objectContaining({ mode,
      telemetry: expect.objectContaining({ imuArchive: [combined.telemetry.imuArchive![1]] }) }))
    const fits = combined.telemetry.motion!.segments
    expect(fits.map(s => s.startMs)).toEqual([100, 1100])
    expect(fits[0]).toEqual(existing.telemetry.motion!.segments[0])
  })
  it('refits the whole timeline when the earlier GPS changes', async () => {
    const { append, combined } = prepare('vqf')
    combined.telemetry.samples.push({ cts: 100, speed2D: 7, speed3D: 7, altitude: 0, lat: 40, lon: 116 })
    await append()
    expect(mocks.analyze.mock.calls[0][0].telemetry.imuArchive).toHaveLength(2)
    expect(combined.telemetry.motion!.segments.map(s => s.startMs)).toEqual([1100])
  })
  it('aborts the edit on worker failure and leaves the project intact', async () => {
    const { append, existing } = prepare('auto')
    const original = structuredClone(existing)
    mocks.analyze.mockImplementation(() => { throw Error('analysis failure') })
    await expect(append()).rejects.toThrow('analysis failure')
    expect(existing).toEqual(original)
  })
})

describe('export request IPC boundary', () => {
  it.each(['qtrle', 'prores4444'].flatMap(format => [1, 2, 3, 4].map(renderWorkers => ({ format, renderWorkers }))))(
    'keeps source size and selected transforms for $format with $renderWorkers workers', async ({ format, renderWorkers }) => {
      const project = payload()
      project.sectorTiming = { s1: { lat: 30.001, lon: 106.001 }, s2: { lat: 30.002, lon: 106.002 } }
      project.excludedLaps = { '1000:61000': true }
      const selected = project.widgets[1]
      Object.assign(selected, { x: 0.23, y: 0.31, w: 0.4, h: 0.2, rotation: 17 })
      const result = await handler('export:start')(event, project, 'youtube-1080p', { format, renderWorkers, widgetIds: [selected.id] })
      expect(result).toBe('overlay.mov')
      expect(mocks.save).toHaveBeenCalledExactlyOnceWith({ filters: [{ name: 'Transparent MOV', extensions: ['mov'] }], defaultPath: 'overlay.mov' })
      const options = mocks.run.mock.calls[0][0] as RunExportOptions
      expect(options.widgets).toEqual([selected])
      expect(options.widgets[0]).toBe(selected)
      expect(options.settings).toMatchObject({ format, renderWorkers, width: 2704, height: 1520, fps: 50 })
      expect(options.settings.videoBitrateKbps).toBeUndefined()
      expect(options.settings.audioBitrateKbps).toBeUndefined()
      expect(options).toMatchObject({ trimStartMs: 200, trimEndMs: 800 })
      expect(options.clips).toBe(project.imported.clips)
      expect(options.sectorTiming).toBe(project.sectorTiming)
      expect(options.excludedLaps).toBe(project.excludedLaps)
    }
  )

  it('preserves legacy video callers and their delivery preset', async () => {
    const project = payload()
    await handler('export:start')(event, project, 'youtube-1080p')
    const options = mocks.run.mock.calls[0][0] as RunExportOptions
    expect(options.widgets).toBe(project.widgets)
    expect(options.settings).toMatchObject({ format: 'video', width: 1920, height: 1080 })
    expect(options.settings.videoBitrateKbps).toBeGreaterThan(0)
    expect(mocks.save.mock.calls[0][0].defaultPath).toBe('export.mp4')
  })

  it.each([
    { format: 'h264-alpha' }, { renderWorkers: 5 }, { renderWorkers: '4' },
    { format: 'qtrle', widgetIds: [] }, { format: 'prores4444', widgetIds: ['missing'] }
  ])('rejects invalid requests before opening a dialog or starting export: %j', async request => {
    await expect(handler('export:start')(event, payload(), undefined, request)).rejects.toThrow()
    expect(mocks.save).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it('returns from a cancelled save dialog without starting export', async () => {
    mocks.save.mockResolvedValueOnce({ canceled: true })
    await expect(handler('export:start')(event, payload(), undefined, { format: 'qtrle' })).resolves.toBeNull()
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it('passes cancel to an in-flight transparent request and releases the controller afterwards', async () => {
    const request: OverlayExportRequest = { format: 'qtrle', renderWorkers: 4 }
    mocks.run.mockImplementationOnce((options: RunExportOptions) => new Promise<void>((_resolve, reject) => {
      options.signal!.addEventListener('abort', () => reject(new ExportCancelledError()), { once: true })
    }))
    const result = handler('export:start')(event, payload(), undefined, request)
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledOnce(), { interval: 1 })
    const signal = (mocks.run.mock.calls[0][0] as RunExportOptions).signal!
    await handler('export:cancel')()
    expect(signal.aborted).toBe(true)
    await expect(result).resolves.toBeNull()
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith('export:cancelled')
    await expect(handler('export:cancel')()).resolves.toBeUndefined()
  })
})
