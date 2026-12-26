import { describe, expect, it } from 'vitest'
import type { TelemetrySample } from '../types'
import { crossingHeadingAt, detectLapCrossings, detectLapCrossingsDetailed, fastestLapRange, getLapStateAt, lapTimesFromCrossings, legacyLapCrossingsForMigration, nearestLatLon } from './laps'
// Numbering convention under test: the first crossing (e.g. the moment the user scrubs to the
// line and marks it) starts Lap 1 immediately -- there's no separate untimed "Lap 0/out-lap"
// segment before it, so setting the start/finish never appears to "jump to Lap 2" right away.

function makeSample(cts: number, overrides: Partial<TelemetrySample> = {}): TelemetrySample {
  return { cts, lat: 0, lon: 0, altitude: 0, speed2D: 0, speed3D: 0, ...overrides }
}

/**
 * Builds samples that loop past a fixed start/finish point `lapCount` times, each lap
 * `lapDurationMs` long, sampled every `stepMs`. Crossings (distance minima) are phase-shifted to
 * land at lapDurationMs/2, 3*lapDurationMs/2, ... -- safely inside the array, since crossing
 * detection intentionally only considers interior samples (a bracketing sample on each side is
 * needed to confirm a local minimum, so genuine first/last-sample crossings are structurally
 * unrepresentable -- fine in practice, since a real recording essentially never starts or ends on
 * the exact video frame of a line crossing).
 */
function makeLoopedSamples(lapCount: number, lapDurationMs: number, stepMs: number): TelemetrySample[] {
  const startFinish = { lat: 51.5, lon: -0.1 }
  const samples: TelemetrySample[] = []
  const totalMs = lapCount * lapDurationMs
  for (let cts = 0; cts <= totalMs; cts += stepMs) {
    const angle = (2 * Math.PI * (cts - lapDurationMs / 2)) / lapDurationMs
    // Travel through the marker on a circle. The old one-dimensional cosine
    // stopped and reversed at the marker with a reported speed of zero.
    const radius = 60
    const speed = 2 * Math.PI * radius / (lapDurationMs / 1000)
    samples.push(makeSample(cts, {
      lat: startFinish.lat + radius * Math.sin(angle) / 111195,
      lon: startFinish.lon + radius * (1 - Math.cos(angle)) / (111195 * Math.cos(startFinish.lat * Math.PI / 180)),
      speed2D: speed, speed3D: speed
    }))
  }
  return samples
}

describe('detectLapCrossings', () => {
  const startFinish = { lat: 51.5, lon: -0.1 }

  function at(cts: number, northM: number, speed = 10): TelemetrySample {
    return makeSample(cts, { lat: startFinish.lat + northM / 111195, lon: startFinish.lon, speed2D: speed, speed3D: speed })
  }

  it('cannot manufacture laps while parked on the marker, even with a stuck speed reading', () => {
    const parked = Array.from({ length: 401 }, (_, i) => at(i * 100, 0, 0))
    expect(legacyLapCrossingsForMigration(parked, startFinish, 15)).toEqual([100, 10100, 20100, 30100])
    expect(detectLapCrossings(parked, startFinish)).toEqual([])
    expect(detectLapCrossings(parked.map(s => ({ ...s, speed2D: 5 })), startFinish)).toEqual([])
    expect(fastestLapRange(detectLapCrossings(parked, startFinish))).toBeNull()
  })

  it('rejects low-speed GPS drift without starting the cooldown before a real pass', () => {
    const samples = Array.from({ length: 31 }, (_, i) => at(i * 100, i - 15, 0.12))
    samples.push(...[-20, -10, 0, 10, 20].map((m, i) => at(4000 + i * 1000, m)))
    expect(detectLapCrossings(samples, startFinish)).toEqual([6000])
  })

  it('requires a departure from the radius to rearm, even after the minimum lap duration', () => {
    const inside = [-10, 0, 10, ...Array(11).fill(10), 0, -10, 0, 10, 20]
    const samples = inside.map((m, i) => at(1000 * i, m))
    expect(detectLapCrossings(samples, startFinish)).toEqual([1000])
  })

  it('ignores a turn-back and a wrong-way pass, but keeps a later slow forward pass', () => {
    const samples = [
      ...[-20, -10, 0, 10, 20].map((m, i) => at(1000 * i, m)),
      ...[20, 10, 1, 10, 20].map((m, i) => at(20000 + 1000 * i, m)),
      ...[20, 10, 0, -10, -20].map((m, i) => at(40000 + 1000 * i, m)),
      ...Array.from({ length: 21 }, (_, i) => at(60000 + 1000 * i, 2 * i - 20, 2))
    ]
    expect(detectLapCrossings(samples, startFinish)).toEqual([2000, 70000])
  })

  it('does not let a single closer reverse pass flip the direction of a whole session', () => {
    const samples = [0, 20000, 40000].flatMap((start, i) => [-20, -10, 0, 10, 20].map((m, j) => ({
      ...at(start + j * 1000, i === 0 ? -m : m), lon: startFinish.lon + i * 0.00003
    })))
    expect(detectLapCrossings(samples, startFinish)).toEqual([22000, 42000])
  })

  it('cannot confirm motion using fixes across a GPS break', () => {
    const samples = [at(0, -10), at(100, -1), at(200, 0), at(300, 0), at(600, 10)]
    samples[3].lat += 1
    expect(detectLapCrossings(samples, startFinish)).toEqual([])
  })

  it('keeps a crossing on a continuous sharp bend without accepting a reversal', () => {
    const bend = Array.from({ length: 25 }, (_, i) => {
      const a = (i - 12) * 0.2
      return { ...at(i * 100, 5 * Math.sin(a)), lon: startFinish.lon + 5 * (1 - Math.cos(a)) / (111195 * Math.cos(startFinish.lat * Math.PI / 180)) }
    })
    expect(detectLapCrossings(bend, startFinish)).toEqual([1200])
    expect(detectLapCrossings(bend.map((_, i) => at(i * 100, Math.abs(i - 12))), startFinish)).toEqual([])
  })

  it('accepts a slow, steady pass and a crossing soon after GPS recovery, using only connected fixes', () => {
    const slow = Array.from({ length: 41 }, (_, i) => at(i * 100, (i - 20) * 0.08, 0.8))
    expect(detectLapCrossings(slow, startFinish)).toEqual([2000])
    const afterGap = [at(0, -50), ...Array.from({ length: 10 }, (_, i) => at(5000 + i * 100, i - 2))]
    expect(detectLapCrossings(afterGap, startFinish)).toEqual([5200])
    expect(detectLapCrossings([at(0, -10), at(5000, 0), at(5100, 1)], startFinish)).toEqual([])
  })

  it('locks the user-selected direction independently of the majority and refuses a parked fix', () => {
    const samples = [0, 20000, 40000].flatMap((start, i) => [-20, -10, 0, 10, 20]
      .map((m, j) => at(start + j * 1000, i === 1 ? -m : m)))
    const headingDeg = crossingHeadingAt(samples, startFinish, 15, 22000)
    expect(headingDeg).toBeCloseTo(180)
    expect(detectLapCrossings(samples, startFinish)).toEqual([2000, 42000])
    expect(detectLapCrossings(samples, { ...startFinish, headingDeg: headingDeg! })).toEqual([22000])
    expect(crossingHeadingAt(samples, startFinish, 15, 10000)).toBeNull()
    expect(crossingHeadingAt(samples, startFinish, 15, 0)).toBeNull()
    expect(crossingHeadingAt(samples.map(p => ({ ...p, speed2D: 0 })), startFinish, 15, 22000)).toBeNull()
  })

  it('separates the original sample, interpolated crossing and manual time', () => {
    const points = [-2.3, -1.3, -0.3, 0.7, 1.7].map((m, i) => at(i * 100, m))
    expect(detectLapCrossings(points, startFinish)).toEqual([200])
    const [pass] = detectLapCrossingsDetailed(points, { ...startFinish, interpolate: true }, 15, 10000, { '0': 40 })
    expect(pass.rawCts).toBe(200)
    expect(pass.crossingCts).toBeCloseTo(230, 4)
    expect(pass.cts).toBeCloseTo(270, 4)
  })

  it('detects one crossing per lap for a clean looped track', () => {
    const samples = makeLoopedSamples(4, 30000, 200)
    const crossings = detectLapCrossings(samples, startFinish, 15, 5000)
    // Crossings phase-shifted to 15000, 45000, 75000, 105000 -- see makeLoopedSamples.
    expect(crossings.length).toBe(4)
    for (let i = 1; i < crossings.length; i++) {
      expect(crossings[i] - crossings[i - 1]).toBeCloseTo(30000, -3)
    }
  })

  it('requires minLapMs between crossings to avoid double-counting a slow wobble near the line', () => {
    const samples = [1000, 7000, 30000].flatMap(t => [at(t - 1000, -22, 22), at(t, 0, 22), at(t + 1000, 22, 22)])
    expect(detectLapCrossings(samples, startFinish, 20, 5000)).toEqual([1000, 7000, 30000])
    const crossings = detectLapCrossings(samples, startFinish, 20, 10000)
    expect(crossings).toEqual([1000, 30000])
  })

  it('returns no crossings if the track never comes near the start/finish point', () => {
    const samples = Array.from({ length: 20 }, (_, i) => makeSample(i * 1000, { lat: 51.6, lon: -0.2 }))
    expect(detectLapCrossings(samples, startFinish)).toEqual([])
  })

  it('handles too few samples without throwing', () => {
    expect(detectLapCrossings([], startFinish)).toEqual([])
    expect(detectLapCrossings([makeSample(0)], startFinish)).toEqual([])
  })

  describe('manual per-crossing adjustments', () => {
    it('nudges a single crossing by the given signed ms, leaving the others untouched', () => {
      const samples = makeLoopedSamples(4, 30000, 200)
      const raw = detectLapCrossings(samples, startFinish, 15, 5000)
      const adjusted = detectLapCrossings(samples, startFinish, 15, 5000, { '1': -133 })
      expect(adjusted[0]).toBe(raw[0])
      expect(adjusted[1]).toBe(raw[1] - 133)
      expect(adjusted[2]).toBe(raw[2])
      expect(adjusted[3]).toBe(raw[3])
    })

    it('applies independent adjustments to multiple crossings at once', () => {
      const samples = makeLoopedSamples(4, 30000, 200)
      const raw = detectLapCrossings(samples, startFinish, 15, 5000)
      const adjusted = detectLapCrossings(samples, startFinish, 15, 5000, { '0': 100, '2': -50 })
      expect(adjusted).toEqual([raw[0] + 100, raw[1], raw[2] - 50, raw[3]])
    })

    it('clamps an adjustment so it can never cross past a neighboring crossing (defensive against a huge nudge)', () => {
      const samples = makeLoopedSamples(3, 30000, 200)
      const raw = detectLapCrossings(samples, startFinish, 15, 5000)
      // A wildly large forward nudge on crossing 0 should stop just short of crossing 1's ORIGINAL position.
      const adjusted = detectLapCrossings(samples, startFinish, 15, 5000, { '0': 1_000_000 })
      expect(adjusted[0]).toBe(raw[1] - 1)
      expect(adjusted[1]).toBe(raw[1])
    })

    it('an empty adjustments object is a no-op, identical to omitting the parameter', () => {
      const samples = makeLoopedSamples(4, 30000, 200)
      const withEmpty = detectLapCrossings(samples, startFinish, 15, 5000, {})
      const withoutParam = detectLapCrossings(samples, startFinish, 15, 5000)
      expect(withEmpty).toEqual(withoutParam)
    })
  })

  describe('manually deleting a false lap (ignoredCrossings)', () => {
    it('excludes a deleted crossing from the returned list, keeping the others', () => {
      const samples = makeLoopedSamples(4, 30000, 200)
      const raw = detectLapCrossings(samples, startFinish, 15, 5000)
      const withDeletion = detectLapCrossings(samples, startFinish, 15, 5000, {}, { '1': true })
      expect(withDeletion).toEqual([raw[0], raw[2], raw[3]])
    })

    it('deleting a crossing does not renumber the raw index of any other crossing', () => {
      // Deleting crossing 1 must not shift crossing 2's own identity to "1" -- a later nudge/delete
      // keyed by rawIndex 2 should keep targeting what was originally crossing 2.
      const samples = makeLoopedSamples(4, 30000, 200)
      const raw = detectLapCrossings(samples, startFinish, 15, 5000)
      const result = detectLapCrossings(samples, startFinish, 15, 5000, { '2': 100 }, { '1': true })
      expect(result).toEqual([raw[0], raw[2] + 100, raw[3]])
    })

    it('an empty ignoredCrossings object is a no-op', () => {
      const samples = makeLoopedSamples(4, 30000, 200)
      const withEmpty = detectLapCrossings(samples, startFinish, 15, 5000, {}, {})
      const withoutParam = detectLapCrossings(samples, startFinish, 15, 5000)
      expect(withEmpty).toEqual(withoutParam)
    })
  })
})

describe('detectLapCrossingsDetailed', () => {
  const startFinish = { lat: 51.5, lon: -0.1 }

  it('reports every detected crossing with its stable rawIndex and ignored flag', () => {
    const samples = makeLoopedSamples(3, 30000, 200)
    const detailed = detectLapCrossingsDetailed(samples, startFinish, 15, 5000, {}, { '1': true })
    expect(detailed.map((c) => c.rawIndex)).toEqual([0, 1, 2])
    expect(detailed.map((c) => c.ignored)).toEqual([false, true, false])
  })

  it('filtering out ignored entries and mapping to cts matches plain detectLapCrossings', () => {
    const samples = makeLoopedSamples(3, 30000, 200)
    const ignored = { '1': true }
    const detailed = detectLapCrossingsDetailed(samples, startFinish, 15, 5000, {}, ignored)
    const plain = detectLapCrossings(samples, startFinish, 15, 5000, {}, ignored)
    expect(
      detailed
        .filter((c) => !c.ignored)
        .map((c) => c.cts)
    ).toEqual(plain)
  })
})

describe('lapTimesFromCrossings', () => {
  it('computes durations between consecutive crossings, excluding the out-lap', () => {
    expect(lapTimesFromCrossings([0, 30000, 65000, 95000])).toEqual([30000, 35000, 30000])
  })

  it('returns an empty array for 0 or 1 crossings', () => {
    expect(lapTimesFromCrossings([])).toEqual([])
    expect(lapTimesFromCrossings([1000])).toEqual([])
  })
})

describe('fastestLapRange', () => {
  it('finds the single fastest completed lap across the whole session, not "as of" any query time', () => {
    // Laps: 30000, 35000, 30000 (crossings[0,30000,65000,95000]) -- tied fastest at index 0, but
    // argmin picks the FIRST tie, matching Math.min semantics used elsewhere in this codebase.
    const crossings = [0, 30000, 65000, 95000]
    expect(fastestLapRange(crossings)).toEqual({ lapNumber: 1, startCts: 0, endCts: 30000, timeMs: 30000 })
  })

  it('picks a genuinely faster later lap over an earlier one', () => {
    // Laps: 30000, 24000 (faster), 36000.
    const crossings = [0, 30000, 54000, 90000]
    expect(fastestLapRange(crossings)).toEqual({ lapNumber: 2, startCts: 30000, endCts: 54000, timeMs: 24000 })
  })

  it('returns null when fewer than one full lap exists', () => {
    expect(fastestLapRange([])).toBeNull()
    expect(fastestLapRange([5000])).toBeNull()
  })
})

describe('getLapStateAt', () => {
  // Realistic: video starts before the driver ever reaches the line (first crossing at 5s, not 0).
  // Laps (between consecutive crossings): 30000, 35000, 30000.
  const crossings = [5000, 35000, 70000, 100000]

  it('reports lap 1 in progress, no completed laps yet, before the first crossing', () => {
    const state = getLapStateAt(crossings, 0)
    expect(state.lapNumber).toBe(1)
    expect(state.currentLapElapsedMs).toBe(0)
    expect(state.lastLapMs).toBeNull()
    expect(state.bestLapMs).toBeNull()
    expect(state.isNewBest).toBe(false)
    expect(state.history).toEqual([])
  })

  it('starts Lap 1 (not Lap 2) right at the first crossing -- the bug report this guards against', () => {
    const state = getLapStateAt(crossings, 5000) // the instant of the first crossing itself
    expect(state.lapNumber).toBe(1)
    expect(state.currentLapElapsedMs).toBe(0)
  })

  it('reports the correct in-progress lap and elapsed time mid-lap, with lap 1 now in history', () => {
    const state = getLapStateAt(crossings, 45000) // 10s into lap 2 (started at crossings[1]=35000)
    expect(state.lapNumber).toBe(2)
    expect(state.currentLapElapsedMs).toBe(10000)
    expect(state.lastLapMs).toBe(30000) // lap 1: crossings[0] -> crossings[1] = 5000 -> 35000
    expect(state.bestLapMs).toBe(30000)
    expect(state.isNewBest).toBe(true) // only one lap so far -- it's automatically the best
    expect(state.history).toEqual([{ lapNumber: 1, timeMs: 30000, isBest: true }])
  })

  it('reports the most recently completed lap, running best, and lap history', () => {
    const state = getLapStateAt(crossings, 101000) // just after the 4th crossing
    expect(state.lapNumber).toBe(4)
    expect(state.currentLapElapsedMs).toBe(1000)
    expect(state.lastLapMs).toBe(30000) // lap 3: 70000 -> 100000
    expect(state.bestLapMs).toBe(30000) // min(30000, 35000, 30000)
    expect(state.isNewBest).toBe(true) // lap 3 ties the best set on lap 1
    expect(state.history).toEqual([
      { lapNumber: 3, timeMs: 30000, isBest: true },
      { lapNumber: 2, timeMs: 35000, isBest: false },
      { lapNumber: 1, timeMs: 30000, isBest: true }
    ])
  })

  it('marks isNewBest false when the last lap is slower than an earlier best', () => {
    const state = getLapStateAt(crossings, 71000) // just after 70000, lap 2 (35000->70000, 35000ms) just completed
    expect(state.lastLapMs).toBe(35000)
    expect(state.bestLapMs).toBe(30000) // lap 1 (30000) is still faster
    expect(state.isNewBest).toBe(false)
  })

  it('caps history length at 50 most recent laps (comfortably covers the F1 timing tower\'s max row count)', () => {
    const manyCrossings = Array.from({ length: 60 }, (_, i) => i * 30000) // 59 completed laps by the end
    const state = getLapStateAt(manyCrossings, 60 * 30000)
    expect(state.history.length).toBe(50)
    expect(state.history[0].lapNumber).toBe(59) // newest first
    expect(state.history[49].lapNumber).toBe(10)
  })

  it('handles zero crossings (start/finish not reached yet) without throwing', () => {
    const state = getLapStateAt([], 5000)
    expect(state.lapNumber).toBe(1)
    expect(state.currentLapElapsedMs).toBe(5000)
    expect(state.lastLapMs).toBeNull()
    expect(state.bestLapMs).toBeNull()
    expect(state.isNewBest).toBe(false)
    expect(state.history).toEqual([])
  })
})

describe('nearestLatLon', () => {
  it('returns the lat/lon of the nearest sample to the given time', () => {
    const samples = [makeSample(0, { lat: 1, lon: 1 }), makeSample(1000, { lat: 1.0001, lon: 1 }), makeSample(2000, { lat: 1.0002, lon: 1 })]
    expect(nearestLatLon(samples, 900)).toEqual({ lat: 1.0001, lon: 1 })
  })

  it('returns null for an empty sample list', () => {
    expect(nearestLatLon([], 500)).toBeNull()
  })
})
