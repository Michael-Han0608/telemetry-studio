import { describe, expect, it, vi } from 'vitest'
import { createCorner, insideCorner, projectCorners, resolveCorners, verifiedCorners } from '@shared/telemetry/corners'
import { cornersSchema } from '@shared/project/schema'
import { computeTrackTiming, trackDistanceAt } from '@shared/telemetry/trackTiming'
import { detectLapTiming } from '@shared/telemetry/laps'
import type { LapExclusionSet } from '@shared/types'
import { parseTracks } from '@shared/project/tracks'
import { circuitDirection } from '@shared/telemetry/trackDirection'
import { ALL_LAPS_EXCLUDED, canReplaceTrack, candidateTrack, captureTrack, confirmLegacyUpgrade, planTrack, suggestionError } from './trackLibrary'
import { OUTLINE_SIZE, recognizeTrack } from '@shared/telemetry/trackRecognition'

function laps(count: number, direction = 1, radius = 80) {
  return Array.from({ length: 240 * count + 1 }, (_, i) => {
    const angle = direction * i * Math.PI / 120
    return {
      lat: 30 + radius * Math.sin(angle) / 111195,
      lon: 106 + radius * (Math.cos(angle) - 1) / (111195 * Math.cos(Math.PI / 6)),
      cts: i * 250, speed2D: 2 * Math.PI * radius / 60, speed3D: 10, altitude: 0
    }
  })
}
const samples = laps(5)
const imported = { clips: [], telemetry: { samples, gpsStream: 'GPS5' as const, deviceName: '',
  accel: [], gyro: [], gravity: [], videoDurationMs: 300000 } }
const project = { startFinish: { lat: 30, lon: 106 }, startFinishRadiusM: 15 }
const model = computeTrackTiming(samples, [0, 60000])
const track = captureTrack('North', project, model.gates, model.route)
const legacy = captureTrack('Legacy', project, model.gates)

describe('local venue and layout classification', () => {
  const profile = { venue: 'North', layout: 'Kart', pending: false }
  const route = { ...track, profile }
  const state = { ...project, imported, crossingAdjustmentsMs: {}, ignoredCrossings: {} }
  const reverse = laps(5, -1)
  const backward = computeTrackTiming(reverse, [0, 60000])
  const inverse = { ...captureTrack('Reverse', project, backward.gates, backward.route), profile }
  it('derives the rotation from travel order, including a reversed layout with the same name and venue', () => {
    expect(circuitDirection(route.outline!)).toBe('counterclockwise')
    expect(circuitDirection(inverse.outline!)).toBe('clockwise')
    for (const library of [[route, inverse], [inverse, route]]) {
      expect(recognizeTrack(samples, library)).toMatchObject({ kind: 'match', name: 'North' })
      expect(recognizeTrack(reverse, library)).toMatchObject({ kind: 'match', name: 'Reverse' })
    }
    expect(planTrack(state, inverse).error).toBeTruthy()
    expect(planTrack({ ...state, imported: { ...imported, telemetry: { ...imported.telemetry, samples: laps(5, 1, 120) } } }, route).error).toBeTruthy()
  })
  it('does not assign a rotation to a self-crossing outline', () => {
    const points = [[0, 0], [1, 1], [0, 1], [2, 0]].map(([lat, lon]) => ({ lat, lon }))
    expect(circuitDirection({ points, lengthM: 250 })).toBe('unknown')
  })
  it('keeps ambiguous paired profiles pending even with explicit manual selection', () => {
    const pending = { ...route, name: 'B', profile: { ...profile, layout: 'Other', pending: true } }
    expect(planTrack(state, pending).error).toBeTruthy()
    for (const tracks of [[pending], [route, pending], [pending, route]]) {
      expect(recognizeTrack(samples, tracks).kind).toBe('ambiguous')
    }
  })
  it('preserves legacy entries and prevents overwriting a different layout or timing condition by name', () => {
    expect(parseTracks(JSON.stringify([legacy, route]))).toEqual([legacy, route])
    expect(() => parseTracks(JSON.stringify([route, route]))).toThrow()
    expect(() => parseTracks(JSON.stringify([{ ...route, profile: { ...profile, venue: ' ' } }]))).toThrow()
    expect(canReplaceTrack(route, structuredClone(route))).toBe(true)
    for (const other of [inverse, track, { ...route, profile: { ...profile, layout: 'Other' } },
      { ...route, startFinishRadiusM: 18 }]) expect(canReplaceTrack(route, other)).toBe(false)
  })
  it('blocks a same-name legacy overwrite before confirmation for any changed detection condition', () => {
    const old = { ...legacy, name: track.name }
    const confirm = vi.fn(() => true)
    for (const changed of [
      { startFinish: { ...project.startFinish, lat: 40 } },
      { startFinish: { ...project.startFinish, lon: 107 } },
      { startFinish: { ...project.startFinish, headingDeg: 0 } },
      { startFinish: { ...project.startFinish, interpolate: true } },
      { startFinishRadiusM: 10 }, { profile }
    ]) {
      const saved = { ...track, ...changed }
      expect(canReplaceTrack(old, saved)).toBe(false)
      expect(confirmLegacyUpgrade(state, old, saved, confirm).kind).toBe('incompatible')
    }
    const reversedState = { ...state, imported: { ...imported, telemetry: { ...imported.telemetry, samples: reverse } } }
    const reversed = captureTrack(track.name, project, backward.gates, backward.route)
    expect(confirmLegacyUpgrade(reversedState, old, reversed, confirm).kind).toBe('incompatible')
    expect(confirm).not.toHaveBeenCalled()
  })
  it('upgrades only the outline after confirmation, retaining old pins, corners and timing settings', () => {
    const old = { ...legacy, name: track.name, startFinish: { ...legacy.startFinish, interpolate: false },
      corners: [createCorner(model, project.startFinish, 'T1', 40, 65)!] }
    const before = structuredClone(old)
    const captured = { ...track, sectorTiming: { ...track.sectorTiming, s1: samples[50] } }
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    expect(confirmLegacyUpgrade(state, old, captured, confirm)).toEqual({ kind: 'cancelled' })
    expect(old).toEqual(before)
    expect(confirmLegacyUpgrade(state, old, captured, confirm)).toEqual({
      kind: 'upgrade', track: { ...before, outline: captured.outline }
    })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(old).toEqual(before)
  })
  it('retains GPS identity while excluding all usable laps and restoring one or all', () => {
    const excludedLaps = { '60000:120000': true, '120000:180000': true, '180000:240000': true }
    const all = { ...state, excludedLaps }
    expect(recognizeTrack(samples, [route])).toMatchObject({ kind: 'match', laps: 3 })
    expect(suggestionError(all, route)).toBe(ALL_LAPS_EXCLUDED)
    expect(planTrack(all, route)).toEqual({ error: ALL_LAPS_EXCLUDED })
    const restoredSets: LapExclusionSet[] = [{ '60000:120000': true, '180000:240000': true }, {}, { '1:2': true }]
    for (const restored of restoredSets) {
      const current = { ...state, excludedLaps: restored }
      expect(suggestionError(current, route)).toBeNull()
      expect(planTrack(current, route)).toMatchObject({ clearsEdits: false })
    }
    expect(suggestionError({ ...all, startFinishRadiusM: 9 }, route)).toBeNull()
    expect(planTrack(all, inverse).error).not.toBe(ALL_LAPS_EXCLUDED)
  })
  it('previews automatic gates without changing invalid manual ones or crossing decisions', () => {
    const edited = { ...state, sectorTiming: { s1: samples[160], s2: samples[80] }, crossingAdjustmentsMs: { '1': 20 } }
    const original = structuredClone(edited)
    expect(candidateTrack(edited, false)).toBeNull()
    const candidate = candidateTrack(edited, true)
    expect(candidate?.verified).toBe(true)
    expect(candidate?.track.sectorTiming.s1.anchor).toBeDefined()
    expect(edited).toEqual(original)
  })
})

describe('custom corner regions', () => {
  const pin = (name: string, a: number, b: number) => createCorner(model, project.startFinish, name, a, b)!
  const corners = [pin('T1', 50, 100), pin('T2', 140, 180), pin('T3', 460, 20)]
  const state = { ...project, imported, corners, sectorTiming: track.sectorTiming,
    ignoredCrossings: {}, crossingAdjustmentsMs: { '0': 20 }, excludedLaps: { '60000:120000': true } }
  const saved = captureTrack('Test', state, model.gates, model.route)

  it('uses lap distance on both sides of a wrapped region, without drawing a chord', () => {
    const regions = resolveCorners(model, project.startFinish, corners)!
    expect(regions.map(r => r.name)).toEqual(['T1', 'T2', 'T3'])
    expect(regions[2].paths).toHaveLength(2)
    for (const d of [0, 10, 470, 500]) expect(insideCorner(regions[2], d)).toBe(true)
    expect(insideCorner(regions[2], 240)).toBe(false)
    expect(insideCorner(regions[0], trackDistanceAt(model, 8000)!)).toBe(true)
    expect(trackDistanceAt(model, -10)).toBeNull()
    const excluded = computeTrackTiming(samples, [0, 60000], undefined, new Set([1]))
    expect(trackDistanceAt(excluded, 8000)).toBeNull()
    expect(projectCorners(samples, regions)[2].paths).toHaveLength(2)
  })

  it('refuses overlapping, invalid, reversed or unverified geometry', () => {
    expect(createCorner(model, project.startFinish, 'T1', -1, 100)).toBeNull()
    for (const extra of [pin('X', 51, 75), pin('X', 15, 30), pin('X', 215, 216)]) {
      expect(resolveCorners(model, project.startFinish, [...corners, extra])).toBeNull()
    }
    expect(resolveCorners(null, null, corners)).toBeNull()
    const reverse = computeTrackTiming(laps(4, -1), [0, 60000])
    expect(resolveCorners(reverse, project.startFinish, corners)).toBeNull()
    expect(cornersSchema.safeParse([...corners, pin('t1', 260, 300)]).success).toBe(false)
    expect(cornersSchema.safeParse([{ ...corners[0], entry: { lat: 30, lon: 106 } }]).success).toBe(false)
  })

  it('keeps corners near a moved seam even when the old progress is unrelated', () => {
    // Move to 92 m: T1 now exits about 8 m past the cut.
    const moved = computeTrackTiming(samples, [11000, 71000])
    const result = resolveCorners(moved, samples[44], corners)!
    expect(result).toHaveLength(3)
    expect(result.find(r => r.name === 'T1')!.end).toBeCloseTo(100 - model.routeLengthM * 11 / 60, 1)
  })

  it('keeps an independent region when two same-direction passes make another ambiguous', () => {
    // Tangent loops share a direction near T1 but are 40 m apart at T2.
    const outer = laps(1, 1, 100).slice(1).map(p => ({ ...p, cts: 60000 + p.cts * 1.25 }))
    const tangent = computeTrackTiming([...laps(1), ...outer], [0, 135000])
    const origin = samples[20]
    const pins = [createCorner(tangent, origin, 'T1', 70, 100)!,
      createCorner(tangent, origin, 'T2', 230, 270)!]
    const snapshot = structuredClone(pins)
    expect(verifiedCorners(tangent, project.startFinish, pins).map(r => r.name)).toEqual(['T2'])
    expect(resolveCorners(tangent, project.startFinish, pins)).toBeNull()
    expect(pins).toEqual(snapshot)
  })

  it('reprojects after a start move and never modifies the saved anchors', () => {
    const moved = computeTrackTiming(samples, [30000, 90000])
    const snapshot = structuredClone(corners)
    const result = resolveCorners(moved, samples[120], corners)!
    expect(result.find(r => r.name === 'T1')!.start).toBeCloseTo(model.routeLengthM / 2 + 50, 1)
    expect(corners).toEqual(snapshot)
  })

  it('preserves manual edits on apply, preserves corners for older tracks and flags replacement', () => {
    expect(saved.corners).toEqual(corners)
    expect(planTrack(state, saved)).toMatchObject({ unchanged: true, replacesCorners: false })
    expect(planTrack(state, track).patch).not.toHaveProperty('corners')
    const other = { ...state, corners: [pin('A', 280, 320)] }
    const plan = planTrack(other, saved)
    expect(plan).toMatchObject({ replacesCorners: true, clearsEdits: false, unchanged: false })
    expect(plan.patch?.corners).toEqual(corners)
    expect(plan.patch?.corners).not.toBe(saved.corners)
    expect(plan.patch).not.toHaveProperty('ignoredCrossings')
    expect(plan.patch).not.toHaveProperty('crossingAdjustmentsMs')
    expect(plan.patch).not.toHaveProperty('excludedLaps')
    const bad = { ...saved, corners: [...corners, pin('Overlap', 70, 90)] }
    expect(planTrack(state, bad).patch).toBeUndefined()
    expect(suggestionError(state, bad)).toMatch(/Corner positions/)
  })
})

describe('GPS track suggestions', () => {
  it('stores a bounded ordered outline without sample times, speeds or individual laps', () => {
    expect(track.outline?.points).toHaveLength(OUTLINE_SIZE)
    expect(track.outline?.lengthM).toBeCloseTo(2 * Math.PI * 80, 0)
    for (const p of track.outline!.points) expect(Object.keys(p).sort()).toEqual(['lat', 'lon'])
  })
  it('recognizes two or more independent forward laps with modest GPS offset', () => {
    const offset = samples.map(p => ({ ...p, lon: p.lon + .00003 }))
    expect(recognizeTrack(offset, [track])).toEqual({ kind: 'match', name: 'North', laps: 3 })
  })
  it('refuses a single complete lap, partial laps, parked samples and missing data', () => {
    for (const partial of [laps(3), samples.slice(0, 300), samples.map(p => ({ ...p, speed2D: 0 })), []]) {
      expect(recognizeTrack(partial, [track]).kind).not.toBe('match')
    }
  })
  it('does not bridge recurring GPS dropouts', () => {
    expect(recognizeTrack(samples.filter((_, i) => i % 240 < 224), [track]).kind).not.toBe('match')
  })
  it('distinguishes reverse driving even with a locked forward line', () => {
    const locked = { ...track, startFinish: { ...track.startFinish, headingDeg: 0 } }
    expect(recognizeTrack(laps(5, -1), [locked]).kind).toBe('reverse')
  })
  it('vetoes a minority of reverse passes in a mostly forward recording', () => {
    const mixed = [...samples, ...laps(2, -1).slice(1).map(p => ({ ...p, cts: 300000 + p.cts }))]
    expect(recognizeTrack(mixed, [track]).kind).toBe('ambiguous')
  })
  it('rejects another location and a different circuit with a shared finish', () => {
    expect(recognizeTrack(samples.map(p => ({ ...p, lat: p.lat + 1 })), [track]).kind).toBe('unknown')
    expect(recognizeTrack(laps(5, 1, 120), [track]).kind).toBe('unknown')
  })
  it('never resolves similar configurations by library order', () => {
    const similar = { ...track, name: 'Alternate', outline: { ...track.outline!,
      points: track.outline!.points.map(p => ({ ...p, lat: p.lat + .0001 })) } }
    for (const tracks of [[similar, track], [track, similar], [track, { ...track, name: 'Copy' }]]) {
      expect(recognizeTrack(samples, tracks).kind).toBe('ambiguous')
    }
  })
  it('does not recommend unusable gates or legacy configurations', () => {
    expect(recognizeTrack(samples, [{ ...track, sectorTiming: {
      s1: track.sectorTiming.s2, s2: track.sectorTiming.s1 } }]).kind).not.toBe('match')
    expect(recognizeTrack(samples, [legacy]).kind).toBe('legacy')
    expect(recognizeTrack(samples, [track, legacy]).kind).toBe('ambiguous')
  })
  it('does not apply a suggestion or remove project edits', () => {
    const state = { ...project, imported, crossingAdjustmentsMs: { '1': 20 },
      ignoredCrossings: {}, excludedLaps: { '60000:120000': true as const }, sectorTiming: { s1: samples[60], s2: null } }
    const snapshot = structuredClone(state)
    expect(recognizeTrack(state.imported.telemetry.samples, [track]).kind).toBe('match')
    expect(suggestionError(state, track)).toBeNull()
    expect(planTrack(state, track)).toMatchObject({ replacesMarkers: true, clearsEdits: false })
    expect(state).toEqual(snapshot)
  })
  it('retains the seven-lap GPS match without allowing a merged circuit into the library', () => {
    const data = laps(9).map((p, i) => {
      // One brief GPS deviation 25 samples before the third crossing.
      const drift = Math.max(0, 17 - 3 * Math.abs(i - (3 * 240 - 25)))
      return { ...p, lon: p.lon + drift / (111195 * Math.cos(Math.PI / 6)) }
    })
    const ignoredCrossings = { '1': true, '2': true, '3': true, '4': true, '5': true, '6': true }
    const state = { ...project, imported: { ...imported, telemetry: { ...imported.telemetry,
      samples: data, videoDurationMs: 540000 } }, ignoredCrossings, crossingAdjustmentsMs: {}, excludedLaps: {} }
    expect(recognizeTrack(data, [track])).toEqual({ kind: 'match', name: 'North', laps: 7 })
    const { crossings } = detectLapTiming(data, project.startFinish, project.startFinishRadiusM, {}, ignoredCrossings)
    expect(crossings).toEqual([60000, 480000])
    const merged = computeTrackTiming(data, crossings)
    expect(merged.gates).toBeNull()
    expect(() => captureTrack('Merged', project, merged.gates, merged.route)).toThrow()
    const error = suggestionError(state, track)
    expect(error).toMatch(/complete circuit/)
    expect(planTrack(state, track)).toEqual({ error })
  })
  it('keeps GPS identity but warns before applying when ignored crossings merge every complete lap', () => {
    const state = { ...project, imported, sectorTiming: structuredClone(track.sectorTiming),
      ignoredCrossings: { '1': true, '2': true }, crossingAdjustmentsMs: { '0': 20 }, excludedLaps: { '60000:120000': true } }
    const snapshot = structuredClone(state)
    expect(recognizeTrack(samples, [track])).toEqual({ kind: 'match', name: 'North', laps: 3 })
    const error = suggestionError(state, track)
    expect(error).toMatch(/complete circuit/)
    expect(planTrack(state, track)).toEqual({ error })
    expect(suggestionError({ ...state, sectorTiming: undefined }, track)).toBe(error)

    const restored = { ...state, ignoredCrossings: { '1': true } }
    expect(suggestionError(restored, track)).toBeNull()
    expect(planTrack(restored, track)).toMatchObject({ unchanged: true, clearsEdits: false })
    const differentLine = { ...state, startFinishRadiusM: 10 }
    expect(suggestionError(differentLine, track)).toBeNull()
    expect(planTrack(differentLine, track)).toMatchObject({ replacesLine: true, clearsEdits: true })
    expect(state).toEqual(snapshot)
  })
})
