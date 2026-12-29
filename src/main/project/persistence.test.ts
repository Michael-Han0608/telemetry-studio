import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs/promises'
import { clearAutosave } from './autosave'
import { probeVideo } from '../video/probe'
import { loadWithRecovery, loadProjectFromFile, saveProjectToFile } from './persistence'
import { createWidget } from '../../shared/widgets/defaults'
import { FORMULA1_FONT_ID } from '../../shared/render/fonts'
import { attachLog, selectSource } from '../../shared/telemetry/external'
import { createTelemetrySampler } from '../../shared/telemetry/sampleAt'
import { detectLapTiming } from '../../shared/telemetry/laps'
import { stitchClipTelemetry } from '../../shared/telemetry/stitchClips'
import type { ClipInfo, ImportResult, ProjectPayload, TelemetrySample, VideoMeta } from '../../shared/types'

vi.mock('../video/probe', async importOriginal => ({
  ...await importOriginal<typeof import('../video/probe')>(),
  probeVideo: vi.fn(async () => { throw new Error('No camera metadata') })
}))
vi.mock('fs/promises', async (load) => {
  const real = await load<typeof import('fs/promises')>()
  return { ...real, rename: vi.fn(real.rename), writeFile: vi.fn(real.writeFile) }
})

function makeVideoMeta(path: string, overrides: Partial<VideoMeta> = {}): VideoMeta {
  return {
    path,
    fileName: path.split(/[\\/]/).pop() ?? path,
    durationMs: 20000,
    fps: 59.94,
    width: 1920,
    height: 1080,
    codec: 'h264',
    pixFmt: 'yuv420p',
    hasAudio: true,
    lrvPath: null,
    ...overrides
  }
}

function makePayload(dir: string, clipCount = 1, crossingAdjustmentsMs: ProjectPayload['crossingAdjustmentsMs'] = {}): ProjectPayload {
  const clips: ClipInfo[] = []
  let offsetMs = 0
  for (let i = 0; i < clipCount; i++) {
    const videoPath = join(dir, `clip${i}.mp4`)
    writeFileSync(videoPath, 'not a real video, just needs to exist')
    clips.push({ video: makeVideoMeta(videoPath), startOffsetMs: offsetMs })
    offsetMs += 20000
  }

  const imported: ImportResult = {
    clips,
    telemetry: {
      deviceName: 'Hero11 Black',
      gpsStream: 'GPS9',
      videoDurationMs: offsetMs,
      samples: [
        { cts: 0, lat: 51.5, lon: -0.1, altitude: 10, speed2D: 5, speed3D: 5.1 },
        { cts: 1000, lat: 51.5001, lon: -0.1001, altitude: 10.2, speed2D: 6, speed3D: 6.1 }
      ],
      accel: [],
      gyro: [],
      gravity: []
    }
  }

  return {
    imported,
    widgets: [createWidget('gpsTrack'), createWidget('speedometerAnalog'), createWidget('timer')],
    startFinish: { lat: 51.5, lon: -0.1 },
    startFinishRadiusM: 15,
    crossingAdjustmentsMs,
    ignoredCrossings: {},
    trimStartMs: 0,
    trimEndMs: offsetMs,
    defaultFontFamily: FORMULA1_FONT_ID
  }
}

function continuousGpsTrack(startCts: number, count: number, startNorthM = 0, stepMs = 1000): TelemetrySample[] {
  return Array.from({ length: count }, (_, i) => ({
    cts: startCts + i * stepMs,
    lat: 30 + (startNorthM + 10 * i * stepMs / 1000) / 111195,
    lon: 106,
    altitude: 300,
    speed2D: 10,
    speed3D: 10
  }))
}

describe('project persistence', () => {
  const dirs: string[] = []

  it('recovers verified camera UTC in memory, tolerating unreadable or replaced clips and preserving known times', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-recording-'))
    dirs.push(dir)
    const p = makePayload(dir, 4)
    const videos = p.imported.clips.map(c => c.video)
    const utc = Date.UTC(2025, 4, 1)
    videos[3].recordedUtcMs = utc + 60000
    const file = join(dir, 'old.gpo')
    await saveProjectToFile(file, p)
    const raw = readFileSync(file, 'utf8')
    vi.mocked(probeVideo).mockClear()
      .mockResolvedValueOnce({ ...videos[0], recordedUtcMs: utc })
      .mockResolvedValueOnce({ ...videos[1], recordedUtcMs: utc + 20000, durationMs: 20100 })
      .mockRejectedValueOnce(new Error('probe failed'))
    const loaded = await loadProjectFromFile(file)
    expect(loaded.imported.clips.map(c => c.video.recordedUtcMs)).toEqual([utc, undefined, undefined, utc + 60000])
    expect(probeVideo).toHaveBeenCalledTimes(3)
    expect(readFileSync(file, 'utf8')).toEqual(raw)
    const saved = join(dir, 'enriched.gpo')
    await saveProjectToFile(saved, loaded)
    expect(JSON.parse(readFileSync(saved, 'utf8')).clips[0].video.recordedUtcMs).toBe(utc)
  })

  it('reopens the camera, VBO and sync settings without access to the original log file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-external-'))
    dirs.push(dir)
    const payload = makePayload(dir)
    payload.imported.clips[0].video.recordedUtcMs = 1750000000000
    const camera = payload.imported.telemetry
    const samples = continuousGpsTrack(0, 40).map(p => ({ ...p, headingDeg: 30, satellites: 12, lateralG: 0.2, longitudinalG: -0.5 }))
    const sources = attachLog(camera, { samples, fileName: 'log.vbo', rows: 40, startUtcMs: 5000 })
    payload.imported.telemetry = selectSource(camera, { ...sources, offsetMs: -2000, driftMs: 100, invertLateralG: true })
    const file = join(dir, 'external.gpo')
    await saveProjectToFile(file, payload)
    const loaded = (await loadProjectFromFile(file)).imported
    expect(loaded).toEqual(payload.imported)
    expect(selectSource(loaded.telemetry, { ...loaded.telemetry.sources!, useLog: false }).samples).toEqual(camera.samples)
    expect(createTelemetrySampler(loaded.telemetry).gForceAt(5000).lateralG).toBeCloseTo(-0.2)
  })

  it('persists raw identities independently of crossing interpolation when reopening', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-interpolation-'))
    dirs.push(dir)
    const payload = makePayload(dir, 1, { '1': 40 })
    payload.ignoredCrossings = { '0': true }
    payload.startFinish = { lat: 51.5, lon: -0.1, interpolate: true, headingDeg: 0 }
    payload.imported.telemetry.samples = [0, 12000].flatMap(time =>
      Array.from({ length: 20 }, (_, i) => ({
        cts: time + 100 * i, lat: 51.5 + (i - 2.3) / 111195, lon: -0.1, speed2D: 10, speed3D: 10, altitude: 0
      })))
    const file = join(dir, 'time.gpo')
    await saveProjectToFile(file, payload)
    expect(JSON.parse(readFileSync(file, 'utf8')).crossingReferenceTimes).toEqual([200, 12200])
    const loaded = await loadProjectFromFile(file)
    expect(loaded.startFinish).toEqual(payload.startFinish)
    expect(loaded.ignoredCrossings).toEqual({ '0': true })
    expect(loaded.crossingAdjustmentsMs).toEqual({ '1': 40 })
    const timing = detectLapTiming(loaded.imported.telemetry.samples, loaded.startFinish!, 15,
      loaded.crossingAdjustmentsMs, loaded.ignoredCrossings)
    expect(timing.crossings[0]).toBeCloseTo(12270, 3)
  })

  it('saves manual result decisions separately from deleted crossings and defaults older projects to no exclusions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-lap-results-'))
    dirs.push(dir)
    const payload = makePayload(dir, 1, { '0': 40 })
    payload.excludedLaps = { '1000:61000': true }
    const file = join(dir, 'results.gpo')
    await saveProjectToFile(file, payload)
    const loaded = await loadProjectFromFile(file)
    expect(loaded.excludedLaps).toEqual(payload.excludedLaps)
    expect(loaded.crossingAdjustmentsMs).toEqual({ '0': 40 })
    expect(loaded.ignoredCrossings).toEqual({})
    const older = JSON.parse(readFileSync(file, 'utf8'))
    delete older.excludedLaps
    writeFileSync(file, JSON.stringify(older))
    expect((await loadProjectFromFile(file)).excludedLaps).toEqual({})
  })

  it('round-trips fixed sector coordinates and defaults older projects to automatic gates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-sectors-'))
    dirs.push(dir)
    const payload = makePayload(dir)
    payload.sectorTiming = { s1: { lat: 30.0001, lon: 106.0002 }, s2: { lat: 30.0003000123, lon: 106.0004,
      anchor: { headingDeg: 245.142, progress: 0.8534823130198298 } } }
    payload.corners = [{ name: 'T1', origin: { lat: 30, lon: 106 },
      entry: { lat: 30.001, lon: 106, anchor: { headingDeg: 22, progress: .1 } },
      exit: { lat: 30.002, lon: 106, anchor: { headingDeg: 76, progress: .2 } } }]
    const file = join(dir, 'sectors.gpo')
    await saveProjectToFile(file, payload)
    expect((await loadProjectFromFile(file)).sectorTiming).toEqual(payload.sectorTiming)
    const older = JSON.parse(readFileSync(file, 'utf8'))
    expect((await loadProjectFromFile(file)).corners).toEqual(payload.corners)
    delete older.corners
    delete older.sectorTiming
    writeFileSync(file, JSON.stringify(older))
    expect((await loadProjectFromFile(file)).corners).toBeUndefined()
    expect((await loadProjectFromFile(file)).sectorTiming).toEqual({ s1: null, s2: null })
  })

  afterEach(() => {
    dirs.length = 0
  })

  it('round-trips a single-clip project file (widgets, clips, telemetry cache, trim) through save + load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const payload = makePayload(dir)
    const projectPath = join(dir, 'session.gpo')

    await saveProjectToFile(projectPath, payload)
    const loaded = await loadProjectFromFile(projectPath)

    expect(loaded.imported.clips).toEqual(payload.imported.clips)
    expect(loaded.imported.telemetry).toEqual(payload.imported.telemetry)
    expect(loaded.widgets).toEqual(payload.widgets)
    expect(loaded.startFinish).toEqual(payload.startFinish)
    expect(loaded.crossingAdjustmentsMs).toEqual(payload.crossingAdjustmentsMs)
    expect(loaded.trimStartMs).toBe(payload.trimStartMs)
    expect(loaded.trimEndMs).toBe(payload.trimEndMs)
    expect(loaded.defaultFontFamily).toBe(payload.defaultFontFamily)
  })

  it('round-trips manual per-crossing adjustments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const payload = makePayload(dir, 1, { '0': -133, '2': 66 })
    const projectPath = join(dir, 'session.gpo')

    await saveProjectToFile(projectPath, payload)
    const loaded = await loadProjectFromFile(projectPath)

    expect(loaded.crossingAdjustmentsMs).toEqual({ '0': -133, '2': 66 })
  })

  it('round-trips a multi-clip project file with trim points', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const payload = makePayload(dir, 3)
    payload.trimStartMs = 1000
    payload.trimEndMs = 55000
    const projectPath = join(dir, 'session.gpo')

    await saveProjectToFile(projectPath, payload)
    const loaded = await loadProjectFromFile(projectPath)

    expect(loaded.imported.clips.length).toBe(3)
    expect(loaded.imported.clips.map((c) => c.startOffsetMs)).toEqual([0, 20000, 40000])
    expect(loaded.trimStartMs).toBe(1000)
    expect(loaded.trimEndMs).toBe(55000)
  })

  it.each(['current', 'legacy'])('preserves both valid GPS chapters in a %s cache across save and reopen', async (format) => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const payload = makePayload(dir, 2)
    payload.imported.clips[0].video.durationMs = 120000
    payload.imported.clips[1].startOffsetMs = 120000
    payload.imported.clips[1].video.durationMs = 600000
    payload.imported.telemetry.samples = [
      ...continuousGpsTrack(0, 120),
      ...continuousGpsTrack(120000, 600, 6000)
    ]
    payload.imported.telemetry.videoDurationMs = payload.trimEndMs = 720000
    payload.startFinish = null
    const projectPath = join(dir, 'chapters.gpo')
    await saveProjectToFile(projectPath, payload)
    if (format === 'legacy') {
      const project = JSON.parse(readFileSync(projectPath, 'utf8'))
      delete project.crossingReferenceTimes
      delete project.gpsTrackFilterVersion
      writeFileSync(projectPath, JSON.stringify(project))
    }
    const cacheBefore = readFileSync(join(dir, JSON.parse(readFileSync(projectPath, 'utf8')).telemetryCacheFile), 'utf8')
    const projectBefore = readFileSync(projectPath, 'utf8')

    const loaded = await loadProjectFromFile(projectPath)
    expect(loaded.imported.telemetry.samples).toEqual(payload.imported.telemetry.samples)
    const originalSampler = createTelemetrySampler(payload.imported.telemetry)
    const loadedSampler = createTelemetrySampler(loaded.imported.telemetry)
    expect(loadedSampler.hasPositionAt(60000)).toBe(true)
    expect(loadedSampler.sessionStatsAt(0, 720000)).toEqual(originalSampler.sessionStatsAt(0, 720000))
    expect(readFileSync(join(dir, JSON.parse(readFileSync(projectPath, 'utf8')).telemetryCacheFile), 'utf8')).toBe(cacheBefore)
    expect(readFileSync(projectPath, 'utf8')).toBe(projectBefore)

    const updatedPath = join(dir, 'resaved.gpo')
    await saveProjectToFile(updatedPath, loaded)
    expect((await loadProjectFromFile(updatedPath)).imported.telemetry).toEqual(payload.imported.telemetry)
  })

  it('keeps short chapters and the last GPS packet at the video end when reopening', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const payload = makePayload(dir, 2)
    payload.imported.clips[0].video.durationMs = 90
    payload.imported.clips[1].startOffsetMs = 90
    payload.imported.clips[1].video.durationMs = 100
    payload.imported.telemetry.samples = [
      ...continuousGpsTrack(0, 2, 0, 50),
      ...continuousGpsTrack(90, 3, 6000, 50)
    ]
    payload.imported.telemetry.videoDurationMs = payload.trimEndMs = 190
    payload.startFinish = null
    const projectPath = join(dir, 'short-chapters.gpo')
    await saveProjectToFile(projectPath, payload)

    expect((await loadProjectFromFile(projectPath)).imported.telemetry.samples).toEqual(payload.imported.telemetry.samples)
  })

  it('preserves already-cleaned GPS packets that spill across a video chapter boundary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const payload = makePayload(dir, 2)
    payload.imported.clips[0].video.durationMs = 1990
    payload.imported.clips[1].startOffsetMs = 1990
    payload.imported.clips[1].video.durationMs = 2010
    payload.imported.telemetry = stitchClipTelemetry([
      { durationMs: 1990, telemetry: { ...payload.imported.telemetry, samples: continuousGpsTrack(0, 3), videoDurationMs: 1990 } },
      { durationMs: 2010, telemetry: { ...payload.imported.telemetry, samples: continuousGpsTrack(0, 3, 6000), videoDurationMs: 2010 } }
    ])
    payload.trimEndMs = 4000
    payload.startFinish = null
    expect(payload.imported.telemetry.samples.map((s) => s.cts)).toEqual([0, 1000, 2000, 2990, 3990])
    const projectPath = join(dir, 'packet-overlap.gpo')
    await saveProjectToFile(projectPath, payload)

    expect((await loadProjectFromFile(projectPath)).imported.telemetry).toEqual(payload.imported.telemetry)
  })

  it('throws a clear error naming which clip no longer exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const payload = makePayload(dir, 2)
    const projectPath = join(dir, 'session.gpo')
    await saveProjectToFile(projectPath, payload)

    // Simulate only the SECOND clip having been moved/deleted after saving.
    const { unlinkSync } = await import('fs')
    const secondClipPath = payload.imported.clips[1].video.path
    unlinkSync(secondClipPath)

    await expect(loadProjectFromFile(projectPath)).rejects.toThrow(/Source video not found/)
    await expect(loadProjectFromFile(projectPath)).rejects.toThrow(new RegExp(secondClipPath.replace(/\\/g, '\\\\')))
  })

  it('rejects a corrupted project file instead of silently loading garbage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const projectPath = join(dir, 'broken.gpo')
    writeFileSync(projectPath, JSON.stringify({ version: 2, widgets: 'not-an-array' }))

    await expect(loadProjectFromFile(projectPath)).rejects.toThrow()
  })

  it('migrates an old v1 (single-clip) project file into the current v2 shape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const videoPath = join(dir, 'clip.mp4')
    writeFileSync(videoPath, 'not a real video, just needs to exist')

    const telemetryFileName = 'v1session.gpo.telemetry.json'
    writeFileSync(
      join(dir, telemetryFileName),
      JSON.stringify({
        deviceName: 'Hero9 Black',
        gpsStream: 'GPS5',
        videoDurationMs: 15000,
        samples: [{ cts: 0, lat: 1, lon: 2, altitude: 3, speed2D: 4, speed3D: 5 }]
      })
    )

    const v1Project = {
      version: 1,
      id: 'old-id',
      sourceVideo: {
        path: videoPath,
        fileName: 'clip.mp4',
        durationMs: 15000,
        fps: 29.97,
        width: 1280,
        height: 720,
        codec: 'h264',
        pixFmt: 'yuv420p'
        // no hasAudio -- v1 predates that field entirely
      },
      telemetryCacheFile: telemetryFileName,
      widgets: [],
      startFinish: null
    }
    const projectPath = join(dir, 'v1session.gpo')
    writeFileSync(projectPath, JSON.stringify(v1Project))

    const loaded = await loadProjectFromFile(projectPath)

    expect(loaded.imported.clips).toEqual([{ video: { ...v1Project.sourceVideo, hasAudio: true, lrvPath: null }, startOffsetMs: 0 }])
    expect(loaded.trimStartMs).toBe(0)
    expect(loaded.trimEndMs).toBe(15000)
    expect(loaded.startFinish).toBeNull()
  })

  it('loads an existing v2 project whose gpsTrack style predates the speed/braking color-mode fields', async () => {
    // Simulates a project saved before colorMode/slowColor/fastColor/brakingColor/acceleratingColor/
    // neutralColor/brakingThresholdMps2 were added to gpsStyleSchema -- those fields must be zod
    // `.default(...)`, not required, or a real already-saved file like this would fail to parse.
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const videoPath = join(dir, 'clip.mp4')
    writeFileSync(videoPath, 'not a real video, just needs to exist')

    const telemetryFileName = 'oldgps.gpo.telemetry.json'
    writeFileSync(
      join(dir, telemetryFileName),
      JSON.stringify({ deviceName: 'Hero9 Black', gpsStream: 'GPS5', videoDurationMs: 15000, samples: [] })
    )

    const projectWithOldGpsStyle = {
      version: 2,
      id: 'old-gps-style-id',
      clips: [
        {
          video: {
            path: videoPath,
            fileName: 'clip.mp4',
            durationMs: 15000,
            fps: 29.97,
            width: 1280,
            height: 720,
            codec: 'h264',
            pixFmt: 'yuv420p',
            hasAudio: true
          },
          startOffsetMs: 0
        }
      ],
      telemetryCacheFile: telemetryFileName,
      widgets: [
        {
          id: 'w1',
          type: 'gpsTrack',
          x: 0,
          y: 0,
          w: 0.2,
          h: 0.2,
          rotation: 0,
          zIndex: 1,
          style: {
            lineColor: '#ffffff',
            lineWidth: 3,
            lineOpacity: 0.85,
            dotColor: '#ff3b30',
            dotRadius: 7,
            dotGlow: true
            // no colorMode/slowColor/fastColor/brakingColor/acceleratingColor/neutralColor/brakingThresholdMps2
          }
        }
      ],
      startFinish: null,
      trimStartMs: 0,
      trimEndMs: 15000
    }
    const projectPath = join(dir, 'oldgps.gpo')
    writeFileSync(projectPath, JSON.stringify(projectWithOldGpsStyle))

    const loaded = await loadProjectFromFile(projectPath)
    const gpsWidget = loaded.widgets[0]
    if (gpsWidget.type !== 'gpsTrack') throw new Error('expected a gpsTrack widget')
    expect(gpsWidget.style.colorMode).toBe('solid')
    expect(gpsWidget.style.brakingThresholdMps2).toBe(1.5)

    // This fixture's video object also predates lrvPath entirely (written before LRV sidecar
    // support existed) -- confirms videoMetaSchema's .default(null) covers a real already-saved file.
    expect(loaded.imported.clips[0].video.lrvPath).toBeNull()

    // The telemetry cache fixture above also predates accel/gyro/gravity entirely (written before
    // the G-Force Diagram/Roll Angle widgets added IMU parsing) -- confirms telemetryDataSchema's
    // .default([]) fields cover this real scenario, not just the widget-style ones.
    expect(loaded.imported.telemetry.accel).toEqual([])
    expect(loaded.imported.telemetry.gyro).toEqual([])
    expect(loaded.imported.telemetry.gravity).toEqual([])

    // This fixture's widget and project object also predate fontFamily/defaultFontFamily entirely
    // (written before the font picker feature existed) -- confirms both new fields fall back to
    // "inherit"/the bundled default rather than failing to parse.
    expect(gpsWidget.fontFamily).toBeNull()
    expect(loaded.defaultFontFamily).toBe(FORMULA1_FONT_ID)
  })

  it.each(['missing', 'stale'])('rediscovers an LRV sidecar when its saved path is %s', async (savedPath) => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const sourcePath = join(dir, 'GH010230.MP4')
    const lrvPath = join(dir, 'GL010230.LRV')
    writeFileSync(sourcePath, 'not a real video')
    writeFileSync(lrvPath, 'not a real lrv')

    const payload = makePayload(dir)
    payload.imported.clips[0].video = { ...makeVideoMeta(sourcePath), lrvPath: null }
    const projectPath = join(dir, 'legacy.gpo')
    await saveProjectToFile(projectPath, payload)
    const legacy = JSON.parse(readFileSync(projectPath, 'utf8'))
    if (savedPath === 'missing') delete legacy.clips[0].video.lrvPath
    else legacy.clips[0].video.lrvPath = join(dir, 'missing.LRV')
    writeFileSync(projectPath, JSON.stringify(legacy))

    const loaded = await loadProjectFromFile(projectPath)
    expect(loaded.imported.clips[0].video.lrvPath).toBe(lrvPath)
  })

  it.each([true, false])('keeps nudges, deletions and exclusions on surviving passes after removing a parked fix (references %s)', async (references) => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-parked-'))
    dirs.push(dir)
    const payload = makePayload(dir)
    const point = payload.imported.telemetry.samples[0]
    const passes = [20000, 40000, 60000, 80000]
    payload.imported.telemetry.samples = [
      ...[0, 1000, 2000].map(cts => ({ ...point, cts, speed2D: 0, speed3D: 0 })),
      ...passes.flatMap(time => [-1, 0, 1].map(dt => ({
        ...point, cts: time + dt * 1000, lat: point.lat + dt * 20 / 111195, speed2D: 20, speed3D: 20
      })))
    ]
    payload.crossingAdjustmentsMs = { '0': -20, '2': 40 }
    payload.ignoredCrossings = { '0': true, '3': true }
    payload.excludedLaps = { '1000:20000': true, '40000:80000': true }
    const file = join(dir, 'parked.gpo')
    await saveProjectToFile(file, payload)
    const older = JSON.parse(readFileSync(file, 'utf8'))
    if (references) older.crossingReferenceTimes = [1000, ...passes]
    else delete older.crossingReferenceTimes
    writeFileSync(file, JSON.stringify(older))

    const loaded = await loadProjectFromFile(file)
    expect(loaded.crossingAdjustmentsMs).toEqual({ '1': 40 })
    expect(loaded.ignoredCrossings).toEqual({ '2': true })
    const timing = detectLapTiming(loaded.imported.telemetry.samples, loaded.startFinish!, loaded.startFinishRadiusM,
      loaded.crossingAdjustmentsMs, loaded.ignoredCrossings, loaded.excludedLaps)
    expect(timing.crossings).toEqual([20000, 40040, 80000])
    expect([...timing.excludedLapNumbers]).toEqual([2])
    await saveProjectToFile(file, loaded)
    expect(await loadProjectFromFile(file)).toEqual(loaded)
  })

  it('cleans legacy telemetry in memory and remaps corrections by time rather than shifted crossing index', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gpo-persist-'))
    dirs.push(dir)
    const payload = makePayload(dir)
    const point = payload.imported.telemetry.samples[0]
    payload.imported.telemetry.samples = [
      { ...point, cts: 0, lat: 52 },
      { ...point, cts: 1000 }, // old false crossing from a huge GPS snap
      { ...point, cts: 2000, lat: 53 },
      ...[-1, 0, 1, 2].map(dt => ({ ...point, cts: 21000 + 1000 * dt, lat: 51.5 + dt * 10 / 111195,
        lon: -0.10014, speed2D: 10, speed3D: 10 }))
    ]
    payload.crossingAdjustmentsMs = { '0': 123, '1': 40 }
    payload.ignoredCrossings = { '0': true, '1': true }
    const projectPath = join(dir, 'legacy-gps.gpo')
    await saveProjectToFile(projectPath, payload)
    const legacy = JSON.parse(readFileSync(projectPath, 'utf8'))
    delete legacy.crossingReferenceTimes
    delete legacy.gpsTrackFilterVersion
    writeFileSync(projectPath, JSON.stringify(legacy))
    const cachePath = join(dir, JSON.parse(readFileSync(projectPath, 'utf8')).telemetryCacheFile)
    const cacheBefore = readFileSync(cachePath, 'utf8')
    const projectBefore = readFileSync(projectPath, 'utf8')

    const loaded = await loadProjectFromFile(projectPath)
    expect(loaded.imported.telemetry.samples.map(s => s.cts)).toEqual([20000, 21000, 22000, 23000])
    expect(loaded.crossingAdjustmentsMs).toEqual({ '0': 40 })
    expect(loaded.ignoredCrossings).toEqual({ '0': true })
    expect(readFileSync(cachePath, 'utf8')).toBe(cacheBefore)
    expect(readFileSync(projectPath, 'utf8')).toBe(projectBefore)

    const updatedPath = join(dir, 'updated.gpo')
    await saveProjectToFile(updatedPath, loaded)
    const reopened = await loadProjectFromFile(updatedPath)
    expect(reopened.imported.telemetry).toEqual(loaded.imported.telemetry)
    expect(reopened.crossingAdjustmentsMs).toEqual(loaded.crossingAdjustmentsMs)
    expect(reopened.ignoredCrossings).toEqual(loaded.ignoredCrossings)
  })
})

describe('snapshot publication', () => {
  afterEach(() => { vi.clearAllMocks() })

  it.each(['cache', 'manifest', 'rename'])('keeps the previous pair after a failed %s write', async (stage) => {
    const dir = mkdtempSync(join(tmpdir(), 'snapshot-'))
    const path = join(dir, 'a.gpo')
    const a = makePayload(dir)
    await saveProjectToFile(path, a)
    const b = makePayload(dir, 2)
    b.imported.telemetry.deviceName = 'changed'
    const fail = Object.assign(new Error('full'), { code: 'ENOSPC' })
    const real = await vi.importActual<typeof import('fs/promises')>('fs/promises')
    if (stage === 'rename') {
      vi.mocked(fs.rename).mockImplementationOnce(real.rename).mockRejectedValueOnce(fail)
    } else {
      const write = vi.mocked(fs.writeFile)
      if (stage === 'manifest') write.mockImplementationOnce(real.writeFile).mockImplementationOnce(real.writeFile)
      write.mockRejectedValueOnce(fail)
    }
    await expect(saveProjectToFile(path, b)).rejects.toThrow('full')
    expect((await loadProjectFromFile(path)).imported).toEqual(a.imported)
    expect((await fs.readdir(dir)).filter(p => p.endsWith('.tmp') || p.endsWith('.telemetry.json'))).toHaveLength(1)
    await saveProjectToFile(path, b)
    expect((await loadProjectFromFile(path)).imported).toEqual(b.imported)
  })

  it('keeps the readable backup after recovery and overwrite when the current video goes offline', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'offline-recording-'))
    try {
      const path = join(dir, 'recover.gpo')
      const a = makePayload(dir)
      const b = makePayload(dir, 2)
      await saveProjectToFile(path, a)
      await saveProjectToFile(path, b)
      await fs.rename(b.imported.clips[1].video.path, join(dir, 'moved.mp4'))
      await expect(loadProjectFromFile(path)).rejects.toThrow('Source video not found')
      const recovered = await loadWithRecovery(path, async () => true)
      expect(recovered.imported).toEqual(a.imported)
      const previous = await fs.readFile(path + '.previous', 'utf8')
      await saveProjectToFile(path, recovered)
      expect(await fs.readFile(path + '.previous', 'utf8')).toBe(previous)
      await fs.writeFile(path, '{')
      expect((await loadWithRecovery(path, async () => true)).imported).toEqual(a.imported)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('serializes autosaves, detects mixed data, recovers on consent and clears only its own generations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'snapshot-'))
    const path = join(dir, 'autosave.gpo')
    const saves = ['a', 'b', 'c'].map(name => {
      const value = makePayload(dir)
      value.imported.telemetry.deviceName = name
      return saveProjectToFile(path, value)
    })
    await Promise.all(saves)
    expect((await fs.readdir(dir)).filter(p => p.endsWith('.telemetry.json'))).toHaveLength(2)
    expect((await loadProjectFromFile(path)).imported.telemetry.deviceName).toBe('c')
    const cache = JSON.parse(readFileSync(path, 'utf8')).telemetryCacheFile
    writeFileSync(join(dir, cache), JSON.stringify(makePayload(dir).imported.telemetry))
    await expect(loadWithRecovery(path, async () => false)).rejects.toThrow('does not match')
    const recovered = await loadWithRecovery(path, async () => true)
    expect(recovered.imported.telemetry.deviceName).toBe('b')
    await saveProjectToFile(path, recovered)
    writeFileSync(path, '{')
    expect((await loadWithRecovery(path, async () => true)).imported.telemetry.deviceName).toBe('b')
    const other = join(dir, 'user.telemetry.json')
    writeFileSync(other, 'keep')
    await clearAutosave(path)
    expect(readFileSync(other, 'utf8')).toBe('keep')
    expect((await fs.readdir(dir)).some(f => f.endsWith('.previous'))).toBe(false)
  })
})
