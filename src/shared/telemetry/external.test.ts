import { describe, expect, it } from 'vitest'
import type { TelemetryData, TelemetrySample, VboLog } from '../types'
import { attachLog, cameraTrack, clockOffset, matchSpeeds, quality, selectSource, speedAt } from './external'
import { createTelemetrySampler } from './sampleAt'
import { parseVbo } from './vbo'

function point(cts: number, speed2D = 10): TelemetrySample {
  return { cts, speed2D, speed3D: speed2D, lat: 40 + cts / 11119500, lon: 116, altitude: 10 }
}
function camera(samples: TelemetrySample[] = []): TelemetryData {
  return { samples, deviceName: 'video', gpsStream: samples.length ? 'GPS9' : 'none', videoDurationMs: 8000,
    accel: [], gravity: [], gyro: [] }
}
function log(samples = [0, 40, 80, 120].map(ms => point(ms))): VboLog {
  return { samples, rows: samples.length, fileName: 'test.vbo', startUtcMs: 1200 }
}

describe('external telemetry alignment', () => {
  it('derives each edit from the full original log and preserves the camera streams', () => {
    const t = camera([point(0), point(500)])
    t.accel = [{ cts: 400, x: 1, y: 0, z: 9.8 }]
    const sources = attachLog(t, log())
    expect(sources.gSource).toBe('camera')
    const vbo = selectSource(t, { ...sources, offsetMs: -42, driftMs: 6 })
    expect(vbo.samples.map(p => p.cts)).toEqual([0, 42, 84])
    expect(vbo.accel).toBe(t.accel)
    expect(vbo.gpsStream).toBe('VBO')
    const shifted = selectSource(vbo, { ...sources, offsetMs: 7960 })
    expect(shifted.samples.map(p => p.cts)).toEqual([7960, 8000])
    expect(selectSource(shifted, sources).samples).toEqual(sources.log.samples)
    expect(selectSource(vbo, { ...sources, useLog: false }).samples).toBe(t.samples)
    expect(cameraTrack(vbo).gpsStream).toBe('GPS9')
    expect(attachLog(vbo, log()).camera.samples).toBe(t.samples)
    expect(() => selectSource(vbo, { ...sources, offsetMs: 8000 })).toThrow(/overlap/)
    expect(() => selectSource(vbo, { ...sources, driftMs: -120 })).toThrow(/clock/)
  })

  it('uses the nearest UTC day and represents a later recording by a positive offset', () => {
    expect(clockOffset(log(), Date.UTC(2026, 0, 1, 23, 59, 59))).toBe(2200)
    expect(clockOffset(log(), Date.UTC(2026, 0, 2, 0, 0, 3))).toBe(-1800)
  })

  it('matches speed patterns at subsecond offsets, rejecting flat or repeating runs', () => {
    const trace = Array.from({ length: 500 }, (_, i) => point(i * 100, 15 + 6 * Math.sin(i * i * 0.00025) + 4 * Math.sin(i / 11)))
    const t = camera(trace.map(p => ({ ...p, cts: p.cts + 3240 })))
    const result = matchSpeeds(attachLog(t, log(trace)))
    expect(result?.offsetMs).toBe(3240)
    expect(result?.score).toBeCloseTo(1)
    const lateFix = camera(trace.map(p => ({ ...p, cts: p.cts + 222800 })))
    lateFix.videoDurationMs = 300000
    expect(matchSpeeds(attachLog(lateFix, log(trace)))?.offsetMs).toBe(222800)
    const flat = trace.map(p => point(p.cts))
    expect(matchSpeeds(attachLog(camera(flat), log(flat)))).toBeNull()
    const repeated = trace.map((p, i) => point(p.cts, 10 + Math.sin(i * Math.PI / 25)))
    expect(matchSpeeds(attachLog(camera(repeated), log(repeated)))).toBeNull()
    expect(matchSpeeds(attachLog(camera(), log(trace)))).toBeNull()
  })

  it.each([75000, 75160, 75200, 75240])('refuses a near tie a full %i ms lap away even off the coarse grid', period => {
    const n = period / 40
    const track = Array.from({ length: 3 * n }, (_, i) => {
      const phase = (i % n) * 2 * Math.PI / n
      const speed = [5, 11, 16, 22, 27, 31].reduce((s, k, id) => s + 1.05 * Math.sin(k * phase + 3.44 * id), 12)
      return point(40 * i, speed + (i < n ? 0.12 * Math.sin(phase * 7) : 0))
    })
    const video = camera(track.slice(n).map(p => ({ ...p, cts: p.cts - period })))
    const rows = track.map(p => {
      const utc = new Date(43200000 + p.cts).toISOString().slice(11, 23).replaceAll(':', '')
      return [utc, p.lat, p.lon, (p.speed2D * 3.6).toFixed(4)].join(' ')
    })
    const parsed = parseVbo(['[column names]', 'time lat_deg lon_deg velocity', '[data]', ...rows].join('\n'), 'laps.vbo')
    expect(parsed.samples).toHaveLength(track.length)
    expect(matchSpeeds(attachLog(video, parsed))).toBeNull()
  })

  it('keeps GPS-based G, smoothing, trails and interpolation inside valid coverage', () => {
    const points = [0, 40, 80, 5080, 5120].map((ms, i) => ({
      ...point(ms, i < 3 ? 10 : 20), lateralG: i < 3 ? -0.3 : 0.5, longitudinalG: 0.2
    }))
    expect(quality(points, 8000)).toEqual({ hz: 25, breaks: 1, longest: 5000, coverage: 0.015 })
    expect(speedAt(points, -1)).toBeNull()
    expect(speedAt(points, 20)).toBe(10)
    expect(speedAt(points, 3000)).toBeNull()
    expect(speedAt(points, 5130)).toBeNull()
    const t = camera()
    const sources = attachLog(t, log(points))
    expect(sources.gSource).toBe('recorded')
    const sampler = createTelemetrySampler(selectSource(t, { ...sources, offsetMs: 500 }))
    expect(sampler.hasImuData).toBe(false)
    expect(sampler.gFollowsGps).toBe(true)
    expect(sampler.hasPositionAt(499)).toBe(false)
    expect(sampler.speedAt(540)).toBeCloseTo(10)
    expect(sampler.gForceAt(540, 10000).lateralG).toBeCloseTo(-0.3)
    expect(sampler.gForceHistoryAt(2000, 10000)).toEqual([])
    expect(sampler.gForceHistoryAt(5580, 10000)).toHaveLength(1)
    const estimated = createTelemetrySampler(selectSource(t, { ...sources, gSource: 'gps' }))
    expect(estimated.gForceAt(5080).longitudinalG).toBe(0)
  })

  it('inverts each recorded axis in the reading and trail without changing input samples or GPS estimates', () => {
    const points = [0, 40, 80].map(cts => ({ ...point(cts), lateralG: 0.5, longitudinalG: -0.7 }))
    const t = camera()
    const sources = attachLog(t, log(points))
    const both = { ...sources, invertLateralG: true, invertLongitudinalG: true }
    const s = createTelemetrySampler(selectSource(t, both))
    expect(s.gForceAt(40).lateralG).toBeCloseTo(-0.5)
    expect(s.gForceAt(40).longitudinalG).toBeCloseTo(0.7)
    expect(s.gForceHistoryAt(80, 80)[0]).toMatchObject({ lateralG: -0.5, longitudinalG: 0.7 })
    expect(points[0]).toMatchObject({ lateralG: 0.5, longitudinalG: -0.7 })
    const one = createTelemetrySampler(selectSource(t, { ...sources, invertLongitudinalG: true }))
    expect(one.gForceHistoryAt(40, 40)[1]).toMatchObject({ lateralG: 0.5, longitudinalG: 0.7 })
    const gps = createTelemetrySampler(selectSource(t, { ...both, gSource: 'gps' }))
    expect(gps.gForceAt(40)).toEqual({ lateralG: 0, longitudinalG: 0 })
  })

  it('estimates signed G through the 360° heading wrap without IMU samples', () => {
    const points = Array.from({ length: 21 }, (_, i) =>
      ({ ...point(i * 100, 9 + i * 0.1), headingDeg: (350 + i) % 360 }))
    const t = camera()
    const s = createTelemetrySampler(selectSource(t, attachLog(t, log(points))))
    expect(s.gForceAt(1000, 50).longitudinalG).toBeCloseTo(1 / 9.81, 3)
    expect(s.gForceAt(1000, 50).lateralG).toBeCloseTo(10 * Math.PI / 18 / 9.81, 3)
  })
})
