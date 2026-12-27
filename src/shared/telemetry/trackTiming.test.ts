import { describe, expect, it } from 'vitest'
import type { LatLon, TelemetrySample } from '../types'
import { getBroadcastTimingFrame } from './broadcastSectors'
import { detectLapTiming } from './laps'
import { computeTrackTiming, planSectorEdit, relocateSectorTiming, getTrackDeltaStateAt, getTrackSectorStateAt, getTrackSectorSummaryAt } from './trackTiming'

function point(fraction: number, radius = 80): LatLon {
  return { lat: 30 + radius * Math.sin(fraction * 2 * Math.PI) / 111195,
    lon: 106 + radius * Math.cos(fraction * 2 * Math.PI) / (111195 * Math.cos(Math.PI / 6)) }
}
function circle(start: number, duration = 60_000, radius = 80): TelemetrySample[] {
  return Array.from({ length: 241 }, (_, i) => ({ ...point(i / 240, radius), cts: start + i * duration / 240,
    altitude: 0, speed2D: 2 * Math.PI * radius / (duration / 1000), speed3D: 10 }))
}
function sequence(...laps: TelemetrySample[][]): TelemetrySample[] {
  return laps.flatMap((lap, index) => index ? lap.slice(1) : lap)
}
const samples = sequence(circle(0), circle(60_000, 66_000), circle(126_000, 54_000), circle(180_000))
const crossings = [0, 60_000, 126_000, 180_000, 240_000]

describe('shared fixed-position track timing', () => {
  it.each([126000, 180000])('skips a repeated reference ending at %s and uses a later single lap', end => {
    const single = computeTrackTiming(samples, [0, end, 240000])
    // At 126s the remaining two laps must be separated by the next real crossing.
    const candidates = computeTrackTiming(samples, [0, ...crossings.filter(t => t >= end)])
    expect(candidates.referenceLapNumber).toBe(2)
    expect(candidates.routeLengthM).toBeCloseTo(2 * Math.PI * 80, 0)
    expect(computeTrackTiming(samples, [0, end]).gates).toBeNull()
    if (end === 126000) expect(single.gates).toBeNull()
  })

  it.each([2, 3, 7])('rejects %i merged laps despite a short GPS deviation near the seam', laps => {
    // Only a few metres near the second finish exceed the 15 m GPS tolerance.
    const data = sequence(...Array.from({ length: laps + 2 }, (_, lap) =>
      circle(lap * 60000, 60000, 175).map((p, i) => {
        const offset = lap === 1 ? Math.max(0, 17 - Math.abs(i - 235) * 3) : 0
        return { ...p, ...point(i / 240, 175 + offset) }
      })))
    const end = laps * 60000
    expect(computeTrackTiming(data, [0, end]).gates).toBeNull()
    const model = computeTrackTiming(data, [0, end, end + 60000, end + 120000])
    expect(model.referenceLapNumber).toBe(2)
    expect(model.curves.map(c => c.lapNumber)).toEqual([2, 3])
    expect(getTrackDeltaStateAt(model, end + 62000).baselineLapMs).toBe(60000)
  })

  it('distinguishes a compact figure eight from two or three concatenated copies of it', () => {
    // Four passes, 28 m wide and 60 m tall, sampled at 10 Hz.
    const data = Array.from({ length: 1201 }, (_, i) => {
      const u = i * 2 * Math.PI / 300
      const speed = Math.hypot(14 * Math.cos(u), 60 * Math.cos(2 * u)) * 2 * Math.PI / 30
      return { lat: 30 + 30 * Math.sin(2 * u) / 111195,
        lon: 106 + 14 * Math.sin(u) / (111195 * Math.cos(Math.PI / 6)),
        cts: i * 100, altitude: 0, speed2D: speed, speed3D: speed }
    })
    const { crossings } = detectLapTiming(data, data[9], 5)
    expect(crossings).toEqual([900, 30900, 60900, 90900])
    const model = computeTrackTiming(data, crossings)
    expect(model.curves).toHaveLength(3)
    expect(model.routeLengthM).toBeCloseTo(250.960, 2)
    for (const end of crossings.slice(2)) {
      expect(computeTrackTiming(data, [crossings[0], end]).gates).toBeNull()
    }
  })

  it('keeps a legitimate circuit passing the line twice when the two lobes differ', () => {
    const other = circle(60000).map(p => ({ ...p, lon: 2 * point(0).lon - p.lon }))
    const model = computeTrackTiming(sequence(circle(0), other), [0, 120000])
    expect(model.routeLengthM).toBeCloseTo(4 * Math.PI * 80, 0)
    expect(model.gates).not.toBeNull()
  })

  it('uses direction and progress rather than hopping onto a nearby return straight', () => {
    // Two 200 m straights run in opposite directions, 16 m apart.
    const xy = (x: number, y: number) => ({ lat: 30 + y / 111195, lon: 106 + x / (111195 * Math.cos(Math.PI / 6)) })
    const loop = Array.from({ length: 217 }, (_, i) => {
      const d = 2 * i
      const position = d <= 200 ? xy(d, 0) : d <= 216 ? xy(200, d - 200) :
        d <= 416 ? xy(416 - d, 16) : xy(0, 432 - d)
      return { ...position, cts: i * 200, altitude: 0, speed2D: 10, speed3D: 10 }
    })
    const times = [0, 43200]
    const auto = { s1: null, s2: null }
    const first = planSectorEdit(loop, computeTrackTiming(loop, times), auto, 's1', 5000)
    if ('error' in first) throw new Error(first.error)
    const second = planSectorEdit(loop, computeTrackTiming(loop, times, first.settings), first.settings, 's2', 31600)
    if ('error' in second) throw new Error(second.error)
    const original = computeTrackTiming(loop, times, second.settings)
    const marker = original.gates!.s2
    expect(marker.anchor!.progress).toBeCloseTo(316 / 432, 3)
    for (const dy of [7.9, 8, 8.1, 13, 14, 16]) {
      const shifted = loop.map(p => ({ ...p, lat: p.lat + dy / 111195 }))
      const model = computeTrackTiming(shifted, [0, 43200], original.gates!)
      expect(model.gates!.s2.distanceM).toBeCloseTo(316, 1)
      const displayed = { lat: +marker.lat.toFixed(7), lon: +marker.lon.toFixed(7) }
      const reapplied = planSectorEdit(shifted, model, second.settings, 's2', displayed)
      if ('error' in reapplied) throw new Error(reapplied.error)
      expect(reapplied.settings).toBe(second.settings)
      const edited = planSectorEdit(shifted, model, second.settings, 's2', { ...displayed, lon: displayed.lon + 0.00001 })
      expect(edited).toEqual({ error: expect.stringMatching(/ambiguous/) })
      // Isolate S2: even landing exactly on the other straight must not mint a new anchor.
      const legacy = computeTrackTiming(shifted, times, { s1: second.settings.s1, s2: displayed })
      expect(legacy.error).toMatch(/ambiguous/)
      expect(legacy.gates).toBeNull()
    }
    const offset = loop.map(p => ({ ...p, lat: p.lat + 16 / 111195 }))
    const near = planSectorEdit(offset, computeTrackTiming(offset, times, second.settings), second.settings, 's2', xy(100, 1))
    expect(near).toHaveProperty('error')
    // Exercise the opposite offset direction for S1 too.
    for (const dy of [7.9, 8, 8.1, 13, 14]) {
      const shifted = loop.map(p => ({ ...p, lat: p.lat - dy / 111195 }))
      expect(computeTrackTiming(shifted, times, second.settings).gates!.s2.distanceM).toBeCloseTo(316, 1)
      expect(computeTrackTiming(shifted, times, { s1: xy(50, 0), s2: marker }).error).toMatch(/ambiguous/)
    }
    for (const anchor of [{ ...marker.anchor!, headingDeg: 90 }, { ...marker.anchor!, progress: 100 / 432 }]) {
      expect(computeTrackTiming(loop, [0, 43200], { s1: null, s2: { ...marker, anchor } }).gates).toBeNull()
    }
  })
  it('restores exact saved pins on both sides of the lap seam without relaxing other matches', () => {
    const settings = { s1: null, s2: null }
    const first = planSectorEdit(samples, computeTrackTiming(samples, crossings), settings, 's1', 3000)
    if ('error' in first) throw new Error(first.error)
    const second = planSectorEdit(samples, computeTrackTiming(samples, crossings, first.settings), first.settings, 's2', 57000)
    if ('error' in second) throw new Error(second.error)
    const saved = JSON.parse(JSON.stringify(second.settings))
    expect(relocateSectorTiming(samples, crossings, saved)).toEqual(second)
    // Moving the crossing within one sample (e.g. enabling interpolation)
    // should rebase the pin even when its new progress is not bit-identical.
    const interpolated = relocateSectorTiming(samples, [100, 60100], saved)
    if ('error' in interpolated) throw new Error(interpolated.error)
    expect(interpolated.settings.s2!.anchor!.progress).toBeLessThan(saved.s2.anchor.progress)
    expect(interpolated.settings.s2!.anchor!.headingDeg).toBe(saved.s2.anchor.headingDeg)
    // An old progress from a different origin cannot resolve the same conflict.
    saved.s2.anchor.progress -= 0.1
    expect(relocateSectorTiming(samples, crossings, saved)).toEqual({ error: expect.stringMatching(/ambiguous/) })
    delete saved.s2.anchor
    expect(relocateSectorTiming(samples, crossings, saved)).toHaveProperty('error')
  })
  it('rejects two same-direction passes after the timing origin changes', () => {
    // Two tangent loops of different sizes. The second passes near the first
    // in the same direction, so neither old progress nor nearest error can decide.
    const outer = circle(60000, 75000, 100).map(p => ({ ...p, lon: p.lon + point(0).lon - point(0, 100).lon }))
    const data = sequence(circle(0), outer)
    const pin = computeTrackTiming(samples, crossings, { s1: point(.15), s2: null }).gates!.s1
    const settings = { s1: pin, s2: null }
    expect(relocateSectorTiming(data, [0, 135000], settings)).toEqual({ error: expect.stringMatching(/ambiguous/) })
    expect(relocateSectorTiming(data, [0], settings)).toHaveProperty('error')
    const single = relocateSectorTiming(samples, crossings, settings)
    if ('error' in single) throw new Error(single.error)
    expect(single.settings.s2).toBeNull()
  })
  it('pins automatic coordinates and anchors unique edits without mutating the other marker', () => {
    const auto = { s1: null, s2: null }
    const model = computeTrackTiming(samples, crossings)
    const gate = model.gates!.s1
    const pinned = planSectorEdit(samples, model, auto, 's1', { lat: +gate.lat.toFixed(7), lon: +gate.lon.toFixed(7) })
    if ('error' in pinned) throw new Error(pinned.error)
    expect(pinned.settings.s1).toEqual({ lat: gate.lat, lon: gate.lon, anchor: gate.anchor })
    const edit = planSectorEdit(samples, computeTrackTiming(samples, crossings, pinned.settings), pinned.settings, 's2', point(.75))
    if ('error' in edit) throw new Error(edit.error)
    expect(edit.settings.s2?.anchor?.progress).toBeCloseTo(.75)
    expect(edit.settings.s1).toBe(pinned.settings.s1)
    expect(pinned.settings.s2).toBeNull()
    expect(planSectorEdit(samples, model, auto, 's2', point(.1))).toHaveProperty('error')
  })
  it('never uses a wait at the finish as a Delta baseline, then uses the first real lap', () => {
    const waiting = Array.from({ length: 400 }, (_, i) => ({ ...samples[0], cts: i * 100, speed2D: 0, speed3D: 0 }))
    const session = [...waiting, ...samples.map(s => ({ ...s, cts: s.cts + 40000 }))]
    const { crossings } = detectLapTiming(session, point(0))
    const model = computeTrackTiming(session, crossings)
    expect(crossings).toEqual([100000, 166000, 220000])
    expect(getTrackDeltaStateAt(model, 122000).baselineLapMs).toBeNull()
    expect(getTrackDeltaStateAt(model, 184000).baselineLapMs).toBe(66000)
  })

  it('uses one circuit and fixed S1/S2 locations even when later laps are faster', () => {
    const model = computeTrackTiming(samples, crossings)
    expect(model.error).toBeNull()
    expect(model.referenceLapNumber).toBe(1)
    expect(model.curves).toHaveLength(4)
    expect(new Set(model.curves.map((c) => c.totalDistanceM)).size).toBe(1)
    expect(model.laps[0].s1).toBeCloseTo(20_000, -1)
    expect(model.laps[1].s1! - 60_000).toBeCloseTo(22_000, -1)
  })

  it('sector cumulative delta equals live delta at BOTH fixed gates on every later lap', () => {
    const model = computeTrackTiming(samples, crossings)
    for (const lap of model.laps.slice(1)) {
      for (const at of [lap.s1!, lap.s2!]) {
        const sector = getTrackSectorStateAt(model, at + 1e-7)!
        const card = getBroadcastTimingFrame(sector.broadcast!, 5, 3)
        const live = getTrackDeltaStateAt(model, at)
        expect(card.deltaMs).not.toBeNull()
        expect(card.deltaMs!).toBeCloseTo(live.deltaMs!, 4)
        expect(card.referenceMs).not.toBeNull()
        expect(live.predictedLapMs).toBeCloseTo(live.baselineLapMs! + live.deltaMs!, 5)
      }
    }
  })

  it('supports manual S1 and S2 locations in driving order and reuses them on every lap', () => {
    const model = computeTrackTiming(samples, crossings, { s1: point(0.25), s2: point(0.75) })
    expect(model.error).toBeNull()
    expect(model.gates!.s1.manual).toBe(true)
    expect(model.laps[0].s1).toBeCloseTo(15_000, -1)
    expect(model.laps[0].s2).toBeCloseTo(45_000, -1)
    expect(model.laps[1].s1! - 60_000).toBeCloseTo(16_500, -1)
    expect(model.laps[1].s2! - 60_000).toBeCloseTo(49_500, -1)
  })

  it.each([
    { s1: point(0.75), s2: point(0.25) },
    { s1: point(0.25), s2: point(0.25) },
    { s1: { lat: 31, lon: 106 }, s2: point(0.75) }
  ])('rejects reversed, duplicate or off-circuit markers without falling back to per-lap thirds', (settings) => {
    const model = computeTrackTiming(samples, crossings, settings)
    expect(model.error).not.toBeNull()
    expect(model.curves).toEqual([])
    expect(getTrackDeltaStateAt(model, 90_000).deltaMs).toBeNull()
  })

  it('does not require a future closing crossing to display partial-lap sectors or delta', () => {
    const partial = samples.filter((s) => s.cts <= 105_000)
    const model = computeTrackTiming(partial, [0, 60_000])
    expect(model.curves).toHaveLength(1)
    const state = getTrackSectorStateAt(model, 83_000)!
    expect(state.currentSector).toBe(2)
    expect(state.currentLapS1Ms).toBeCloseTo(22_000, -1)
    expect(getBroadcastTimingFrame(state.broadcast!, 5, 3).checkpoint).toBe(1)
    expect(getTrackDeltaStateAt(model, 83_000).deltaMs).not.toBeNull()
  })

  it('a 20-second stop only suggests manual review; a resumed full lap still counts by default', () => {
    const moving = circle(60_000)
    const parked = Array.from({ length: 80 }, (_, i) => ({ ...moving[120], cts: 90_250 + i * 250, speed2D: 0 }))
    const paused = [...moving.slice(0, 121), ...parked, ...moving.slice(121).map((s) => ({ ...s, cts: s.cts + 20_000 }))]
    const data = sequence(circle(0), paused, circle(140_000))
    const crosses = [0, 60_000, 140_000, 200_000]
    const model = computeTrackTiming(data, crosses)
    expect(model.laps[1].longStopAt).toBe(100_250)
    expect(model.laps[1].reason).toBeNull()
    expect(model.curves.map((c) => c.lapNumber)).toEqual([1, 2, 3])
    expect(getTrackDeltaStateAt(model, 110_000).deltaMs).not.toBeNull()
    expect(getTrackSectorStateAt(model, 110_000)).not.toBeNull()
    const manual = computeTrackTiming(data, crosses, undefined, new Set([2]))
    expect(manual.curves.map((c) => c.lapNumber)).toEqual([1, 3])
    expect(manual.gates).toEqual(model.gates)
    expect(getTrackDeltaStateAt(manual, 85_000).deltaMs).toBeNull()
    expect(getTrackSectorStateAt(manual, 85_000)?.currentLapExcluded).toBe(true)
    expect(getTrackSectorSummaryAt(manual, 150_000)?.lastLap?.lapNumber).toBe(1)
  })

  it('excludes the same lap from sector bests, broadcast reference, and live delta without moving fixed gates', () => {
    const model = computeTrackTiming(samples, crossings, undefined, new Set([3]))
    expect(model.gates).toEqual(computeTrackTiming(samples, crossings).gates)
    expect(model.curves.map((c) => c.lapNumber)).toEqual([1, 2, 4])
    expect(getTrackDeltaStateAt(model, 150_000).deltaMs).toBeNull()
    const excludedCard = getBroadcastTimingFrame(getTrackSectorStateAt(model, 144_001)!.broadcast!, 5, 3)
    expect(excludedCard.deltaMs).toBeNull()
    expect(excludedCard.resultMs).toBeNull()
    expect(excludedCard.colours).toEqual(['pending', 'pending', 'pending'])
    expect(getTrackSectorSummaryAt(model, 185_000)?.bestS1Ms).toBeCloseTo(20_000, -1)
    expect(getTrackDeltaStateAt(model, 205_000).baselineLapMs).toBe(60_000)
    const card = getBroadcastTimingFrame(getTrackSectorStateAt(model, model.laps[3].s1! + 1e-7)!.broadcast!, 5, 3)
    expect(card.referenceLap).toBe(1)
    expect(card.deltaMs!).toBeCloseTo(getTrackDeltaStateAt(model, model.laps[3].s1!).deltaMs!, 4)
    expect(getTrackDeltaStateAt(computeTrackTiming(samples, crossings), 205_000).baselineLapMs).toBe(54_000)
  })

  it('can exclude every result without moving the route or deleting crossings', () => {
    const model = computeTrackTiming(samples, crossings, undefined, new Set([1, 2, 3, 4]))
    expect(model.referenceLapNumber).toBe(1)
    expect(model.crossings).toEqual(crossings)
    expect(model.curves).toEqual([])
    expect(getTrackSectorSummaryAt(model, 235_000)?.bestS1Ms).toBeNull()
    expect(getTrackDeltaStateAt(model, 205_000).baselineLapMs).toBeNull()
  })

  it('never matches across a GPS gap or allows a gapped lap to become the baseline', () => {
    const gapped = samples.filter((s) => s.cts <= 88_000 || s.cts >= 95_000)
    const model = computeTrackTiming(gapped, crossings)
    expect(model.laps[1].reason).toBe('gps-gap')
    expect(getTrackDeltaStateAt(model, 92_000).deltaMs).toBeNull()
    expect(model.curves.some((c) => c.lapNumber === 2)).toBe(false)
  })

  it('keeps completed summaries finite when the recording ends after a GPS-invalid lap', () => {
    const gapped = samples.filter((s) => s.cts <= 200_000 || s.cts >= 210_000)
    const model = computeTrackTiming(gapped, crossings)
    expect(model.laps[3].reason).toBe('gps-gap')
    const summary = getTrackSectorSummaryAt(model, 240_000)!
    expect(summary.lastLap?.lapNumber).toBe(3)
    expect(summary.lastLap?.totalMs).toBe(54_000)
    for (const best of [summary.bestS1Ms, summary.bestS2Ms, summary.bestS3Ms]) {
      expect(Number.isFinite(best)).toBe(true)
      expect(best).toBeGreaterThan(0)
    }
  })
  it('drops fast sectors from an expired GPS-invalid final interval while preserving completed bests', () => {
    const data = sequence(circle(0), circle(60_000, 45_000))
      .filter(s => s.cts <= 83_000 || s.cts >= 90_000)
    const model = computeTrackTiming(data, [0, 60_000])
    expect(model.laps[1].reason).toBe('gps-gap')
    // Before the gap, the current partial lap's valid checkpoint is available.
    expect(getTrackSectorSummaryAt(model, 80_000)?.bestS1Ms).toBeCloseTo(15_000, -1)
    // After validity expires, only the earlier valid complete lap supplies recap bests.
    const summary = getTrackSectorSummaryAt(model, 94_000)!
    expect(summary.lastLap?.lapNumber).toBe(1)
    expect(summary.bestS1Ms).toBeCloseTo(20_000, -1)
    expect(summary.bestS2Ms).toBeCloseTo(20_000, -1)
    expect(summary.bestS3Ms).toBeCloseTo(20_000, -1)
    const fallback = getTrackSectorStateAt(model, 94_000)!
    expect(fallback.lastLap?.lapNumber).toBe(1)
    expect(fallback.currentSectorElapsedMs).toBe(34_000)
    expect(fallback.currentLapS1Ms).toBeNull()
    expect(fallback.currentLapS2Ms).toBeNull()
    expect(getTrackDeltaStateAt(model, 94_000).deltaMs).toBeNull()
    expect(getBroadcastTimingFrame(fallback.broadcast!, 5, 3)).toMatchObject({
      elapsedMs: 34_000, resultMs: null, colours: ['pending', 'pending', 'pending']
    })
  })

  it('geometry and current progress do not depend on the eventual length of the current lap', () => {
    const normal = computeTrackTiming(samples, crossings)
    const drifting = samples.map((s) => s.cts > 220_000 ? { ...s, lat: s.lat + 0.002 } : s)
    const other = computeTrackTiming(drifting, crossings)
    expect(other.gates).toEqual(normal.gates)
    expect(getTrackDeltaStateAt(other, 205_000)).toEqual(getTrackDeltaStateAt(normal, 205_000))
    expect(other.laps[3].s1).toBe(normal.laps[3].s1)
    expect(other.curves.some((c) => c.lapNumber === 4)).toBe(false)
  })

  it('uses a new fastest baseline only on subsequent laps, and is independent of lookup order', () => {
    const model = computeTrackTiming(samples, crossings)
    expect(getTrackDeltaStateAt(model, 150_000).baselineLapMs).toBe(60_000)
    const later = getTrackDeltaStateAt(model, 205_000)
    expect(later.baselineLapMs).toBe(54_000)
    getTrackDeltaStateAt(model, 75_000)
    expect(getTrackDeltaStateAt(model, 205_000)).toEqual(later)
  })

  it('handles missing GPS or a missing complete circuit without inventing sectors', () => {
    expect(computeTrackTiming([], []).gates).toBeNull()
    const model = computeTrackTiming(circle(0).slice(0, 100), [0])
    expect(model.error).not.toBeNull()
    expect(getTrackSectorStateAt(model, 10_000)?.currentLapS1Ms).toBeNull()
    expect(getTrackDeltaStateAt(model, 10_000).deltaMs).toBeNull()
  })
})
