import { describe, expect, it } from 'vitest'
import type { Track } from '../project/tracks'
import type { TelemetrySample } from '../types'
import { sessionBest, sessionPerformance, verifiedBest, type BestInput } from './personalBest'
import { detectLapTiming } from './laps'
import { recognizeTrack, trackOutline } from './trackRecognition'
import { computeTrackTiming, getTrackDeltaStateAt, getTrackSectorStateAt } from './trackTiming'
import { getBroadcastTimingFrame } from './broadcastSectors'
import { alignReferenceLaps } from './referenceLaps'

// Synthetic circles tangent at the same finish. One turn starts heading north.
function point(turns: number, radius = 80) {
  const angle = turns * 2 * Math.PI
  return { lat: radius * Math.sin(angle) / 111195, lon: radius * (Math.cos(angle) - 1) / 111195 }
}

function circuit(name: string, radius = 80, direction = 1): Track {
  return {
    name, startFinish: point(0), startFinishRadiusM: 15,
    sectorTiming: { s1: point(direction / 3, radius), s2: point(2 * direction / 3, radius) },
    outline: trackOutline(Array.from({ length: 241 }, (_, i) => point(direction * i / 240, radius)))
  }
}

const track = circuit('Loop')
const crossings = [15000, 75000, 129000, 186000]

function recording(direction = 1): BestInput {
  const samples: TelemetrySample[] = []
  function arc(seconds: number, from = 0, to = 1) {
    const steps = seconds * 4
    const speed = 2 * Math.PI * 80 / seconds
    for (let i = from * steps; i < to * steps; i++) {
      samples.push({ ...point(direction * i / steps), cts: samples.length * 250,
        speed2D: speed, speed3D: speed, altitude: 0 })
    }
  }
  arc(60, -0.25, 0) // Partial approach and departure cannot compete with the three complete laps.
  arc(60)
  arc(54)
  arc(57)
  arc(60, 0, 0.25)
  return { samples, durationMs: samples[samples.length - 1].cts, startFinish: point(0),
    startFinishRadiusM: 15, crossingAdjustmentsMs: {}, ignoredCrossings: {}, excludedLaps: {} }
}

describe('personal best eligibility', () => {
  it('selects the fastest complete lap in both the preview and the verified recording', () => {
    const input = recording()
    const model = computeTrackTiming(input.samples, crossings)
    const expected = { lapNumber: 2, startMs: 75000, timeMs: 54000, correctionsMs: [0, 0] }
    expect(sessionBest(input, track, model)).toMatchObject(expected)
    const result = verifiedBest(input, [circuit('Other', 120), track])
    expect(result).toMatchObject({ name: track.name, lap: expected })
    const { sectorsMs } = result!.lap
    for (const split of sectorsMs) expect(split).toBeCloseTo(18000, 0)
    expect(sectorsMs.reduce((sum, time) => sum + time, 0)).toBe(54000)
  })

  it('reports the actual manual split and leaves the other gate automatic', () => {
    const input = { ...recording(), sectorTiming: { s1: point(0.25), s2: null } }
    const best = sessionBest(input, track)
    expect(best).toMatchObject({ lapNumber: 2, manual: [true, false] })
    expect(best!.sectorsMs[0]).toBeCloseTo(13500, 0)
    expect(best!.gatesM[0]).toBeCloseTo(2 * Math.PI * 80 / 4, 1)
    expect(best!.gatesM[1]).toBeCloseTo(2 * Math.PI * 80 * 2 / 3, 1)
  })

  it('archives only qualified real laps in the original order with corrected endpoints', () => {
    const input = recording()
    const full = verifiedBest(input, [track])!
    expect(full.laps.map(l => l.timeMs)).toEqual([60000, 54000, 57000])
    const filtered = verifiedBest({ ...input, crossingAdjustmentsMs: { 1: 20, 2: -30 },
      excludedLaps: { '75000:129000': true } }, [track])!
    expect(filtered.laps).toEqual([{ lapNumber: 1, startMs: 15000, timeMs: 60020 },
      { lapNumber: 3, startMs: 128970, timeMs: 57030 }])
    expect(filtered.lap.lapNumber).toBe(3)
    expect(verifiedBest(input, [track, { ...track, name: 'Twin' }])).toBeNull()
  })

  it('keeps exclusions tied to raw endpoints across corrections, exclusion and restoration', () => {
    const edited = { ...recording(), crossingAdjustmentsMs: { 1: 20, 2: -30 } }
    const corrected = { lapNumber: 2, startMs: 75020, timeMs: 53950, correctionsMs: [20, -30], excluded: 0 }
    expect(sessionBest(edited, track)).toMatchObject(corrected)
    const excluded = { ...edited, excludedLaps: { '75000:129000': true } }
    expect(verifiedBest(excluded, [track])).toMatchObject({ lap: {
      lapNumber: 3, startMs: 128970, timeMs: 57030, correctionsMs: [-30, 0], excluded: 1
    } })
    expect(sessionBest({ ...excluded, excludedLaps: {} }, track)).toMatchObject(corrected)
    expect(sessionBest({ ...edited, excludedLaps: {
      '15000:75000': true, '75000:129000': true, '129000:186000': true
    } }, track)).toBeNull()
  })

  it('rejects both laps sharing a correction beyond the adjacent GPS fixes', () => {
    const input = { ...recording(), crossingAdjustmentsMs: { 2: -500 } }
    expect(sessionBest(input, track)).toMatchObject({ lapNumber: 1, timeMs: 60000 })
    const sparse = input.samples.filter(p => p.cts <= 128000 || p.cts >= 129000)
    expect(sessionBest({ ...input, samples: sparse }, track)).toMatchObject({ lapNumber: 1, timeMs: 60000 })
  })

  it('keeps a prolonged stop out of PB without changing the manual result or GPS', () => {
    const input = recording()
    const samples = input.samples.map(p => p.cts >= 94000 && p.cts <= 105000 ? { ...p, speed2D: 0 } : p)
    const before = structuredClone(samples)
    expect(verifiedBest({ ...input, samples }, [track])?.lap.lapNumber).toBe(3)
    expect(samples).toEqual(before)
  })

  it('retains the intact lap after a merge and never awards an all-merged recording', () => {
    const merged = { ...recording(), ignoredCrossings: { 1: true } }
    expect(verifiedBest(merged, [track])).toMatchObject({ lap: {
      lapNumber: 2, startMs: 129000, timeMs: 57000, ignored: 1
    } })
    expect(sessionBest({ ...merged, excludedLaps: { '129000:186000': true } }, track)).toBeNull()
    expect(verifiedBest({ ...merged, ignoredCrossings: { 1: true, 2: true } }, [track])).toBeNull()
  })

  it('skips the fastest interval if GPS drops out or jumps, keeping the two continuous laps', () => {
    const input = recording()
    const gap = input.samples.filter(p => p.cts < 99000 || p.cts > 102000)
    const jump = input.samples.map(p => p.cts === 100000 ? { ...p, lat: p.lat + 0.01 } : p)
    for (const samples of [gap, jump]) {
      expect(verifiedBest({ ...input, samples }, [track])).toMatchObject({ lap: { lapNumber: 3, timeMs: 57000 } })
    }
  })

  it('requires the finish to be inside the video and enough complete laps for identification', () => {
    const input = recording()
    expect(sessionBest({ ...input, durationMs: 129000 }, track)).toMatchObject({ lapNumber: 2 })
    expect(sessionBest({ ...input, durationMs: 128999 }, track)).toMatchObject({ lapNumber: 1 })
    const single = { ...input, samples: input.samples.filter(p => p.cts <= 90000), durationMs: 90000 }
    expect(sessionBest(single, track)).toMatchObject({ lapNumber: 1 })
    expect(verifiedBest(single, [track])).toBeNull()
  })
})

describe('personal best track identity', () => {
  it('credits reverse driving only to the matching reverse outline', () => {
    const reverse = recording(-1)
    expect(sessionBest(reverse, track)).toBeNull()
    expect(verifiedBest(reverse, [track])).toBeNull()
    expect(verifiedBest(reverse, [track, circuit('Reverse', 80, -1)])).toMatchObject({
      name: 'Reverse', lap: { lapNumber: 2, timeMs: 54000 }
    })
  })

  it('vetoes similar layouts in either order and refuses unrelated or missing outlines', () => {
    const input = recording()
    const similar = circuit('Alternate', 86)
    for (const tracks of [[track, similar], [similar, track], [circuit('Other', 120)], [{ ...track, outline: undefined }]]) {
      expect(verifiedBest(input, tracks)).toBeNull()
    }
  })

  it.each([
    { field: 'position', edit: { startFinish: point(0.005) } },
    { field: 'direction lock', edit: { startFinish: { ...point(0), headingDeg: 0 } } },
    { field: 'interpolation', edit: { startFinish: { ...point(0), interpolate: true } } },
    { field: 'radius', edit: { startFinishRadiusM: 14 } },
    { field: 'missing line', edit: { startFinish: null } }
  ])('does not reuse an otherwise matching outline after a change to $field', ({ edit }) => {
    const input = { ...recording(), ...edit }
    expect(sessionBest(input, track)).toBeNull()
    expect(verifiedBest(input, [track])).toBeNull()
  })
})

describe('session theoretical best', () => {
  // Keep each finish time and the physical route fixed. Each lap wins a different split.
  function mixed() {
    const input = recording()
    const splits = [[16000, 22000, 22000], [19000, 16000, 19000], [20000, 22000, 15000]]
    for (const p of input.samples) {
      const i = crossings.findIndex((start, i) => start <= p.cts && p.cts < crossings[i + 1])
      if (i < 0) continue
      const pos = 3 * (p.cts - crossings[i]) / (crossings[i + 1] - crossings[i])
      const s = Math.floor(pos)
      p.cts = crossings[i] + splits[i].slice(0, s).reduce((sum, ms) => sum + ms, 0) + splits[i][s] * (pos - s)
    }
    return input
  }

  function preview(input: BestInput, tracks: Track[] = [track]) {
    const result = recognizeTrack(input.samples, tracks)
    const match = result.kind === 'match' ? tracks.find(t => t.name === result.name) : undefined
    const timing = detectLapTiming(input.samples, input.startFinish!, input.startFinishRadiusM,
      input.crossingAdjustmentsMs, input.ignoredCrossings, input.excludedLaps)
    const model = computeTrackTiming(input.samples, timing.crossings, input.sectorTiming, timing.excludedLapNumbers)
    return sessionPerformance(input, match, model)
  }

  it('combines only the three independent minima and keeps the real winner for PB', () => {
    const input = mixed()
    const before = structuredClone(input)
    const result = preview(input)!
    expect(result.best).toEqual(verifiedBest(input, [track])!.lap)
    expect(result.best).toMatchObject({ lapNumber: 2, timeMs: 54000 })
    const theory = result.theoretical!
    expect(theory.lapCount).toBe(3)
    expect(theory.timeMs).toBeCloseTo(47000, 1)
    expect(theory.gainMs).toBeCloseTo(7000, 1)
    expect(theory.sectors.map(s => s.lapNumber)).toEqual([1, 2, 3])
    expect(theory.sectors.map(s => Math.round(s.timeMs))).toEqual([16000, 16000, 15000])
    expect(theory.sectors.map(s => Math.round(s.gainMs))).toEqual([3000, 0, 4000])
    expect(input).toEqual(before)
  })

  it('recomputes after excluding donors, the winner, all laps and restoring results', () => {
    const input = mixed()
    input.excludedLaps = { '15000:75000': true }
    expect(preview(input)?.theoretical?.timeMs).toBeCloseTo(50000, 1)
    input.excludedLaps['75000:129000'] = true
    expect(preview(input)).toMatchObject({ best: { lapNumber: 3 },
      theoretical: { lapCount: 1, gainMs: 0, timeMs: 57000 } })
    input.excludedLaps['129000:186000'] = true
    expect(preview(input)).toBeNull()
    expect(preview({ ...input, excludedLaps: {} })?.theoretical?.timeMs).toBeCloseTo(47000, 1)
  })

  it('uses the edited common gates, without borrowing a split from a historical reference', () => {
    const input = { ...mixed(), sectorTiming: { s1: point(0.25), s2: null } }
    const aligned = alignReferenceLaps(input, recording(), [track])
    if (aligned.kind !== 'ok') throw new Error(aligned.kind)
    const model = computeTrackTiming(input.samples, crossings, input.sectorTiming, undefined,
      { timing: aligned.laps[0].timing, eligible: aligned.eligible })
    const result = sessionPerformance(input, track, model)
    expect(result).toEqual(preview(input))
    expect(result?.theoretical?.sectors[0].timeMs).toBeCloseTo(12000, 1)
    expect(result?.theoretical?.sectors[1].timeMs).toBeCloseTo(20750, 1)
    expect(preview({ ...input, sectorTiming: { s1: point(0.85), s2: null } })).toBeNull()
  })

  it('drops the entire donor for a missing or invalid split, even when its first split is fastest', () => {
    const input = mixed()
    const model = computeTrackTiming(input.samples, crossings)
    for (const bad of [null, NaN, model.laps[0].s1, model.laps[0].end]) {
      model.laps[0].s2 = bad
      const theory = sessionPerformance(input, track, model)?.theoretical
      expect(theory?.lapCount).toBe(2)
      expect(theory?.timeMs).toBeCloseTo(50000, 1)
    }
  })

  it('excludes stops, GPS breaks, unsupported corrections, merged laps and truncated video', () => {
    const input = mixed()
    const stopped = input.samples.map(p => p.cts >= 94000 && p.cts <= 105000 ? { ...p, speed2D: 0 } : p)
    const gap = input.samples.filter(p => p.cts < 99000 || p.cts > 102000)
    for (const samples of [stopped, gap]) {
      const theory = preview({ ...input, samples })?.theoretical
      expect(theory?.lapCount).toBe(2)
      expect(theory?.timeMs).toBeCloseTo(53000, 1)
    }
    expect(preview({ ...input, crossingAdjustmentsMs: { 2: -500 } })?.theoretical).toMatchObject({ lapCount: 1, timeMs: 60000 })
    expect(preview({ ...input, ignoredCrossings: { 1: true } })?.theoretical).toMatchObject({ lapCount: 1, timeMs: 57000 })
    expect(preview({ ...input, ignoredCrossings: { 1: true, 2: true } })).toBeNull()
    expect(preview({ ...input, durationMs: 185999 })?.theoretical?.timeMs).toBeCloseTo(51000, 1)
  })

  it('does not score uncertain layouts, reverse travel, unconfirmed tracks or different timing lines', () => {
    const input = mixed()
    expect(preview(input, [track, circuit('Near', 86)])).toBeNull()
    expect(preview(input, [circuit('Other', 120)])).toBeNull()
    expect(preview(input, [{ ...track, profile: { venue: 'Test', layout: 'A', pending: true } }])).toBeNull()
    expect(preview(recording(-1))).toBeNull()
    expect(preview({ ...input, startFinishRadiusM: 14 })).toBeNull()
    expect(preview({ ...input, startFinish: { ...point(0), interpolate: true } })).toBeNull()
    const model = computeTrackTiming(input.samples, crossings)
    model.route = [...model.route].reverse()
    expect(sessionPerformance(input, track, model)?.theoretical).toBeNull()
  })
})

describe('cross-project references', () => {
  function aligned(current = recording(), other = recording()) {
    const result = alignReferenceLaps(current, other, [track])
    if (result.kind !== 'ok') throw new Error(result.kind)
    return result
  }

  it('compares the first full lap by distance, including speed variations inside a sector', () => {
    const other = recording()
    // The historical driver covers 31% of the route in the first 25% of their fastest lap.
    for (const sample of other.samples) if (sample.cts >= 75000 && sample.cts < 129000) {
      const t = (sample.cts - 75000) / 54000
      Object.assign(sample, point(t + 0.06 * Math.sin(2 * Math.PI * t)))
    }
    const current = recording()
    const before = structuredClone([current, other])
    const { laps, eligible, best } = aligned(current, other)
    expect(best.lapNumber).toBe(2)
    expect(laps.map(l => l.lap.lapNumber)).toEqual([2, 3, 1])
    const model = computeTrackTiming(current.samples, crossings, undefined, undefined, { timing: laps[0].timing, eligible })
    const state = getTrackDeltaStateAt(model, 33600)
    expect(state.baselineLapMs).toBe(54000)
    expect(state.deltaMs).toBeCloseTo(5100, 0)
    expect(state.predictedLapMs).toBeCloseTo(59100, 0)
    expect(state.ghostCts).toBeNull()
    expect(state.ghostPosition).toBeDefined()
    expect(getTrackDeltaStateAt(model, 5000).deltaMs).toBeNull()
    expect(getTrackDeltaStateAt(model, 191000).deltaMs).toBeNull()
    expect(getTrackDeltaStateAt(model, 33600)).toEqual(state)
    expect([current, other]).toEqual(before)
  })

  it('re-times a selected non-PB at current gates and shares it with broadcast splits without rewriting session results', () => {
    const current = { ...recording(), sectorTiming: { s1: point(0.25), s2: point(0.75) } }
    const { laps, eligible } = aligned(current)
    const { lap, timing } = laps[1]
    expect(lap.sectorsMs[0]).toBeCloseTo(19000, 0)
    expect(timing.s1! - timing.start).toBeCloseTo(14250, 0)
    expect(timing.s2! - timing.start).toBeCloseTo(42750, 0)
    const model = computeTrackTiming(current.samples, crossings, current.sectorTiming, undefined, { timing, eligible })
    const frame = (cts: number) => getBroadcastTimingFrame(getTrackSectorStateAt(model, cts)!.broadcast!, 5, 5)
    expect(frame(31000).referenceLap).toBe(3)
    expect(frame(31000).deltaMs).toBeCloseTo(750, 0)
    expect(frame(31000).colours[0]).toBe('yellow')
    expect(frame(61000).deltaMs).toBeCloseTo(2250, 0)
    expect(frame(75500).deltaMs).toBe(3000)
    expect(frame(89500).colours[0]).toBe('green')
    expect(getTrackDeltaStateAt(model, 150000).baselineLapMs).toBe(57000)
    expect(sessionBest(current, track, model)).toEqual(sessionBest(current, track))
  })

  it('withholds a paused or unverified comparison even with a completed session best', () => {
    const input = recording()
    const { laps } = aligned(input)
    for (const ref of [null, { timing: laps[1].timing, eligible: [1, 2] }]) {
      const model = computeTrackTiming(input.samples, crossings, undefined, undefined, ref)
      expect(getTrackDeltaStateAt(model, 150000).baselineLapMs).toBeNull()
      const frame = getBroadcastTimingFrame(getTrackSectorStateAt(model, 150000)!.broadcast!, 5, 5)
      expect(frame.referenceMs).toBeNull()
      expect(frame.deltaMs).toBeNull()
    }
    const automatic = computeTrackTiming(input.samples, crossings)
    expect(getTrackDeltaStateAt(automatic, 150000).baselineLapMs).toBe(54000)
  })

  it('checks edits in both sessions and never lists a merged or unsupported lap', () => {
    const input = recording()
    const changed = { ...input, crossingAdjustmentsMs: { 2: -500 } }
    const merged = { ...input, ignoredCrossings: { 1: true } }
    const result = aligned(changed, merged)
    expect(result.eligible).toEqual([1])
    expect(result.laps.map(l => l.lap.timeMs)).toEqual([57000])
    const none = { ...merged, excludedLaps: { '129000:186000': true } }
    expect(alignReferenceLaps(none, input, [track]).kind).toBe('current')
    expect(alignReferenceLaps(input, none, [track]).kind).toBe('ineligible')
    expect(aligned(input, { ...input, excludedLaps: { '75000:129000': true } }).best.lapNumber).toBe(3)
  })

  it('requires unambiguous matching layouts, direction and identical line settings in both sessions', () => {
    const input = recording()
    for (const edit of [{ startFinishRadiusM: 14 }, { startFinish: point(0.005) },
      { startFinish: { ...point(0), headingDeg: 0 } }, { startFinish: { ...point(0), interpolate: true } }]) {
      expect(alignReferenceLaps(input, { ...input, ...edit }, [track]).kind).toBe('line')
      expect(alignReferenceLaps({ ...input, ...edit }, input, [track]).kind).toBe('line')
    }
    expect(alignReferenceLaps(input, recording(-1), [track, circuit('Reverse', 80, -1)]).kind).toBe('layout')
    expect(alignReferenceLaps(input, input, [track, circuit('Near', 86)]).kind).toBe('layout')
  })
})
