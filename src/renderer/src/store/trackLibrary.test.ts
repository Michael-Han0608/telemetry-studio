import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImportResult } from '@shared/types'
import { computeTrackTiming } from '@shared/telemetry/trackTiming'
import { useProjectStore } from './projectStore'
import { detectLapTiming } from '@shared/telemetry/laps'
import { captureTrack, planTrack, readTracks, writeTracks } from './trackLibrary'

const point = (angle: number) => ({ lat: 30 + .001 * Math.sin(angle), lon: 106 + .001 * Math.cos(angle) })
const samples = Array.from({ length: 1201 }, (_, i) => ({
  ...point(i * Math.PI / 120), cts: i * 250, speed2D: 11, speed3D: 11, altitude: 0
}))
const imported: ImportResult = { clips: [], telemetry: { samples, deviceName: 'test', gpsStream: 'GPS5',
  videoDurationMs: 300000, accel: [], gyro: [], gravity: [] } }
const project = { imported, startFinish: point(0), startFinishRadiusM: 15, crossingAdjustmentsMs: { '1': 40 },
  ignoredCrossings: { '3': true }, excludedLaps: { '60000:120000': true as const } }
const { gates } = computeTrackTiming(samples, [0, 60000])
const track = captureTrack('  Test  ', project, gates)

afterEach(() => vi.unstubAllGlobals())

describe('local track library', () => {
  it('freezes automatic gates with heading and progress, without carrying session data', () => {
    expect(track).toEqual({ name: 'Test', startFinish: point(0), startFinishRadiusM: 15,
      sectorTiming: { s1: { lat: gates!.s1.lat, lon: gates!.s1.lon, anchor: gates!.s1.anchor },
        s2: { lat: gates!.s2.lat, lon: gates!.s2.lon, anchor: gates!.s2.anchor } } })
    expect(track.startFinish).not.toBe(project.startFinish)
  })
  it('refuses to freeze a projection with missing evidence but still accepts unique legacy coordinates', () => {
    const s2 = { ...gates!.s2, manual: true, anchor: undefined }
    expect(() => captureTrack('Unverified', project, { ...gates!, s2 })).toThrow(/Unverified/)
    const legacy = { ...track, sectorTiming: { s1: point(1), s2: point(4) } }
    const planned = planTrack(project, legacy)
    expect(planned.patch?.sectorTiming).toEqual(legacy.sectorTiming)
  })
  it('restores manual gates, direction, interpolation and radius into a blank project', () => {
    const line = { ...point(0), headingDeg: 0, interpolate: true }
    const manual = { s1: point(1), s2: point(4) }
    const saved = captureTrack('North', { startFinish: line, startFinishRadiusM: 11 },
      computeTrackTiming(samples, [0, 60000], manual).gates)
    const result = planTrack({ imported, startFinish: null, startFinishRadiusM: 15, crossingAdjustmentsMs: {}, ignoredCrossings: {} }, saved)
    expect(result).toMatchObject({ clearsEdits: false, patch: { startFinish: line, startFinishRadiusM: 11, sectorTiming: manual } })
  })
  it.each([.05, .6])('rebases applied sectors after moving the line by %s radians', angle => {
    const store = useProjectStore.getState()
    store.setImported(imported)
    useProjectStore.setState(planTrack(project, track).patch!)
    const line = { ...point(angle), interpolate: true }
    expect(store.setStartFinish(line)).toBeNull()
    const state = useProjectStore.getState()
    const { crossings } = detectLapTiming(samples, line, state.startFinishRadiusM)
    const model = computeTrackTiming(samples, crossings, state.sectorTiming)
    expect(model.curves.length).toBeGreaterThan(0)
    for (const key of ['s1', 's2'] as const) {
      const old = track.sectorTiming[key], moved = state.sectorTiming[key]!
      expect(moved).toEqual({ ...old, anchor: { headingDeg: old.anchor!.headingDeg, progress: model.gates![key].anchor!.progress } })
      expect(moved.anchor!.progress).toBeLessThan(old.anchor!.progress)
    }
  })
  it('rejects a new line between S1 and S2 or outside the circuit without a partial update', () => {
    const store = useProjectStore.getState()
    store.setImported(imported)
    useProjectStore.setState({ ...project, sectorTiming: track.sectorTiming })
    const before = useProjectStore.getState()
    expect(store.setStartFinish(point(Math.PI))).toMatch(/driving direction/)
    expect(useProjectStore.getState()).toBe(before)
    expect(store.setStartFinish({ lat: 60, lon: 10 })).toMatch(/complete circuit/)
    expect(useProjectStore.getState()).toBe(before)
  })
  it('warns when replacing an existing line even if there are no edits', () => {
    const result = planTrack({ imported, startFinish: point(.05), startFinishRadiusM: 15,
      crossingAdjustmentsMs: {}, ignoredCrossings: {} }, track)
    expect(result).toMatchObject({ replacesLine: true, clearsEdits: false })
  })
  it('retains target corrections for a sector-only change and treats absent interpolation as false', () => {
    const result = planTrack(project, { ...track, startFinish: { ...point(0), interpolate: false } })
    expect(result.unchanged).toBe(false)
    expect(result.clearsEdits).toBe(false)
    expect(result.replacesLine).toBe(false)
    expect(result.patch).not.toHaveProperty('ignoredCrossings')
    expect(result.patch).not.toHaveProperty('excludedLaps')
    expect(result.patch).not.toHaveProperty('crossingAdjustmentsMs')
  })
  it('keeps saved references and lap edits when reapplying independently loaded equivalent settings', () => {
    const state = { ...project, sectorTiming: structuredClone(track.sectorTiming) }
    const saved = { ...structuredClone(track), startFinish: { ...track.startFinish, interpolate: false } }
    const result = planTrack(state, saved)
    expect(result).toMatchObject({ unchanged: true, replacesMarkers: false, replacesLine: false, clearsEdits: false })
    const next = { ...state, ...result.patch }
    for (const key of Object.keys(state) as (keyof typeof state)[]) expect(next[key]).toBe(state[key])
  })
  it('detects a single changed coordinate, anchor value, missing anchor or automatic marker', () => {
    const { s1, s2 } = track.sectorTiming
    for (const sectorTiming of [
      { s1: { ...s1, lat: s1.lat + 1e-9 }, s2 }, { s1, s2: { ...s2, lon: s2.lon - 1e-9 } },
      { s1: { ...s1, anchor: { ...s1.anchor!, progress: s1.anchor!.progress + .001 } }, s2 },
      { s1, s2: { ...s2, anchor: { ...s2.anchor!, headingDeg: 0 } } },
      { s1, s2: { lat: s2.lat, lon: s2.lon } }
    ]) {
      expect(planTrack({ ...project, sectorTiming }, track)).toMatchObject({ unchanged: false, replacesMarkers: true })
    }
    expect(planTrack({ ...project, sectorTiming: { s1, s2: null } }, track))
      .toMatchObject({ unchanged: false, replacesMarkers: false })
  })
  it.each([{ startFinishRadiusM: 10 }, { startFinish: point(.1) }, { startFinish: { ...point(0), headingDeg: 0 } },
    { startFinish: { ...point(0), interpolate: true } }])('flags removal of prior corrections before changing %o', changed => {
    const result = planTrack({ ...project, sectorTiming: track.sectorTiming }, { ...track, ...changed })
    expect(result).toMatchObject({ unchanged: false, clearsEdits: true, patch: { crossingAdjustmentsMs: {}, ignoredCrossings: {}, excludedLaps: {} } })
    expect(project.crossingAdjustmentsMs).toEqual({ '1': 40 })
  })
  it('does not propose a partial change for incompatible geometry or missing GPS', () => {
    for (const proposed of [{ ...track, startFinish: point(0.1), sectorTiming: { s1: point(4), s2: point(1) } },
      { ...track, startFinish: { lat: 60, lon: 10 } }, { ...track, sectorTiming: { s1: { lat: 60, lon: 10 }, s2: point(4) } }])
      expect(planTrack(project, proposed).patch).toBeUndefined()
    expect(planTrack({ ...project, imported: { clips: [], telemetry: { ...imported.telemetry, samples: [] } } }, track).error).toBeTruthy()
  })
  it('flags manual gate replacement independently of line edits and leaves the input unchanged', () => {
    const current = { ...project, sectorTiming: { s1: point(1.5), s2: null } }
    const before = structuredClone(current)
    const proposal = planTrack(current, track)
    expect(proposal).toMatchObject({ replacesMarkers: true, replacesLine: false, clearsEdits: false })
    expect(current).toEqual(before)
    expect(planTrack({ ...current, sectorTiming: track.sectorTiming }, track).replacesMarkers).toBe(false)
  })
  it('migrates legacy coordinates only after validating the complete library', () => {
    const legacy = { ...track, sectorTiming: { s1: point(1), s2: point(4) } }
    let data = '[invalid'
    const replace = vi.fn(() => true)
    vi.stubGlobal('window', { api: { readTrackLibrary: () => ({ raw: null }), replaceTrackLibrary: replace } })
    vi.stubGlobal('localStorage', { getItem: () => data })
    expect(readTracks).toThrow()
    expect(replace).not.toHaveBeenCalled()
    data = JSON.stringify([legacy])
    const saved = readTracks().tracks[0]
    expect(replace).toHaveBeenCalledWith(null, data)
    expect(planTrack(project, saved).patch).toBeDefined()
  })
  it('rejects invalid coordinates, unnamed entries and absent gates', () => {
    expect(() => captureTrack('  ', project, gates)).toThrow()
    expect(() => captureTrack('A', project, null)).toThrow()
    expect(() => captureTrack('A', { ...project, startFinish: { lat: 91, lon: 0 } }, gates)).toThrow()
  })
  it('round trips, detects stale writes and never overwrites damaged storage', () => {
    let raw: string | null = null
    vi.stubGlobal('localStorage', { getItem: () => null })
    vi.stubGlobal('window', { api: {
      readTrackLibrary: () => ({ raw }),
      replaceTrackLibrary: (previous: string | null, next: string) => {
        if (raw !== previous) return false
        raw = next
        return true
      }
    } })
    const empty = readTracks()
    const saved = writeTracks(empty, [track])
    expect(readTracks()).toEqual(saved)
    expect(() => writeTracks(empty, [])).toThrow()
    expect(readTracks().tracks).toEqual([track])
    writeTracks(saved, [])
    expect(readTracks().tracks).toEqual([])
    for (const bad of ['{', '{}', JSON.stringify([track, track]), '[{"name":"incomplete"}]']) {
      raw = bad
      expect(() => readTracks()).toThrow()
      expect(raw).toBe(bad)
    }
  })
})
