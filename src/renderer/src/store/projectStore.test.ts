import { beforeEach, describe, expect, it } from 'vitest'
import type { ImportResult } from '@shared/types'
import { useProjectStore } from './projectStore'

function imported(path: string, durationMs: number, clipCount = 1): ImportResult {
  return {
    clips: Array.from({ length: clipCount }, (_, index) => ({
      video: {
        path: index === 0 ? path : `${path}.${index}`,
        fileName: index === 0 ? path : `${path}.${index}`,
        durationMs: durationMs / clipCount,
        fps: 30,
        width: 1920,
        height: 1080,
        codec: 'h264',
        pixFmt: 'yuv420p',
        hasAudio: true,
        lrvPath: null
      },
      startOffsetMs: (durationMs / clipCount) * index
    })),
    telemetry: {
      deviceName: 'test',
      gpsStream: 'GPS5',
      samples: [],
      videoDurationMs: durationMs,
      accel: [],
      gyro: [],
      gravity: []
    }
  }
}

beforeEach(() => {
  useProjectStore.setState({ imported: null, projectGeneration: 0, currentTimeMs: 0, trimStartMs: 0, trimEndMs: 0, excludedLaps: {} })
})

describe('timing line changes', () => {
  const line = { lat: 30, lon: 106, headingDeg: 270, interpolate: true }
  beforeEach(() => {
    const store = useProjectStore.getState()
    store.setImported(imported('first.mp4', 200_000))
    store.setStartFinish(line)
    store.nudgeCrossing(0, 20)
    store.ignoreCrossing(1)
    store.setLapExcluded('70000:130000', true)
  })

  it('keeps all three manual decisions and the saved state on equivalent writes', () => {
    const before = useProjectStore.getState()
    expect(before.setStartFinish({ ...line })).toBeNull()
    before.setStartFinishRadiusM(before.startFinishRadiusM)
    before.setLineOptions({ headingDeg: 270, interpolate: true })
    expect(useProjectStore.getState()).toBe(before)
    expect(before.crossingAdjustmentsMs).toEqual({ '0': 20 })
    expect(before.ignoredCrossings).toEqual({ '1': true })
    expect(before.excludedLaps).toEqual({ '70000:130000': true })
  })

  it('treats omitted interpolation as nearest-fix timing and respects real option changes', () => {
    const store = useProjectStore.getState()
    store.setStartFinish({ lat: 30, lon: 106 })
    store.nudgeCrossing(0, 20)
    const before = useProjectStore.getState()
    store.setStartFinish({ lat: 30, lon: 106, interpolate: false })
    expect(useProjectStore.getState()).toBe(before)
    store.setStartFinish({ lat: 30, lon: 106, interpolate: true })
    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({})
  })

  it('keeps cleared manual pins intact on a failed restore and permits explicit reset', () => {
    const store = useProjectStore.getState()
    const pins = { s1: null, s2: { lat: 30, lon: 106.001, anchor: { progress: .98, headingDeg: 270 } } }
    store.setSectorTiming(pins)
    store.setStartFinish(null)
    const cleared = useProjectStore.getState()
    expect(cleared.sectorTiming).toBe(pins)
    expect(cleared.startFinish).toBeNull()
    expect(store.setStartFinish({ ...line })).toMatch(/complete circuit/)
    expect(useProjectStore.getState()).toBe(cleared)
    store.setSectorTiming({ s1: null, s2: null })
    expect(store.setStartFinish({ ...line })).toBeNull()
  })

  it('resets lap decisions explicitly on a GPS source change even with the same timing line', () => {
    const store = useProjectStore.getState()
    store.setTrim(5000, 95000)
    const next = imported('first.mp4', 200_000)
    store.replaceGpsSource(next)
    const after = useProjectStore.getState()
    expect(after.imported).toBe(next)
    expect(after.startFinish).toBe(store.startFinish)
    expect(after.sectorTiming).toBe(store.sectorTiming)
    expect(after).toMatchObject({ crossingAdjustmentsMs: {}, ignoredCrossings: {}, excludedLaps: {},
      trimStartMs: 5000, trimEndMs: 95000, projectGeneration: store.projectGeneration })
  })
})

describe('manual lap results', () => {
  it('restores one result without changing crossings or other manual decisions', () => {
    const store = useProjectStore.getState()
    store.setImported(imported('first.mp4', 200_000))
    store.setCrossingAdjustmentsMs({ '1': 40 })
    store.setIgnoredCrossings({ '4': true })
    store.setLapExcluded('1000:61000', true)
    store.setLapExcluded('61000:111000', true)
    store.setLapExcluded('1000:61000', false)
    expect(useProjectStore.getState().excludedLaps).toEqual({ '61000:111000': true })
    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({ '1': 40 })
    expect(useProjectStore.getState().ignoredCrossings).toEqual({ '4': true })
  })
  function pass(start: number, reverse: boolean, eastM = 0) {
    return [-20, -10, 0, 10, 20].map((m, i) => ({
      cts: start + i * 1000, lat: (reverse ? -m : m) / 111195, lon: eastM / 111195,
      altitude: 0, speed2D: 10, speed3D: 10
    }))
  }

  it('does not move a deleted or adjusted reverse pass onto a forward pass on append', () => {
    const store = useProjectStore.getState()
    const first = imported('first.mp4', 30000)
    first.telemetry.samples = [...pass(0, false, 1), ...pass(20000, true)]
    store.setImported(first)
    store.setStartFinish({ lat: 0, lon: 0 })
    store.nudgeCrossing(0, 40)
    store.ignoreCrossing(0)
    const extended = imported('first.mp4', 60000, 2)
    extended.telemetry.samples = [...first.telemetry.samples, ...pass(40000, false)]
    store.updateImportedClips(extended)
    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({})
    expect(useProjectStore.getState().ignoredCrossings).toEqual({})
    expect(useProjectStore.getState().trimEndMs).toBe(60000)
  })

  it('keeps edits when toggling interpolation and drops unmatched edits on a direction change', () => {
    const store = useProjectStore.getState()
    const original = imported('first.mp4', 60000)
    original.telemetry.samples = [...pass(0, false), ...pass(20000, true), ...pass(40000, false)]
    store.setImported(original)
    store.setStartFinish({ lat: 0, lon: 0 })
    store.nudgeCrossing(0, 40)
    store.ignoreCrossing(1)
    store.setLineOptions({ interpolate: true })
    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({ '0': 40 })
    expect(useProjectStore.getState().ignoredCrossings).toEqual({ '1': true })
    store.setLineOptions({ headingDeg: 180 })
    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({})
    expect(useProjectStore.getState().ignoredCrossings).toEqual({})
    store.nudgeCrossing(0, -40)
    store.setLineOptions({ headingDeg: undefined })
    expect(useProjectStore.getState().startFinish).toEqual({ lat: 0, lon: 0, interpolate: true })
    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({})
  })

  it('keeps the same raw fix after an earlier pass appears on a refreshed track', () => {
    const store = useProjectStore.getState()
    const original = imported('first.mp4', 60000)
    original.telemetry.samples = [...pass(20000, false), ...pass(40000, false)]
    store.setImported(original)
    store.setStartFinish({ lat: 0, lon: 0 })
    store.nudgeCrossing(0, 40)
    store.ignoreCrossing(1)
    const next = imported('first.mp4', 60000)
    next.telemetry.samples = [...pass(0, false), ...original.telemetry.samples]
    store.updateImportedClips(next)
    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({ '1': 40 })
    expect(useProjectStore.getState().ignoredCrossings).toEqual({ '2': true })
  })

  it('keeps decisions when appending clips and resets them for a new project', () => {
    const store = useProjectStore.getState()
    store.setImported(imported('first.mp4', 100_000))
    store.setLapExcluded('1000:61000', true)
    store.updateImportedClips(imported('first.mp4', 200_000, 2))
    expect(useProjectStore.getState().excludedLaps).toEqual({ '1000:61000': true })
    store.setImported(imported('new.mp4', 100_000))
    expect(useProjectStore.getState().excludedLaps).toEqual({})
  })
  it.each(['point', 'radius'])('clears decisions when the start/finish %s changes', (setting) => {
    const store = useProjectStore.getState()
    store.setLapExcluded('1000:61000', true)
    if (setting === 'point') store.setStartFinish({ lat: 30, lon: 106 })
    else store.setStartFinishRadiusM(6)
    expect(useProjectStore.getState().excludedLaps).toEqual({})
    store.setExcludedLaps({ '2000:62000': true })
    expect(useProjectStore.getState().excludedLaps).toEqual({ '2000:62000': true })
  })
})

describe('project replacement generation', () => {
  it('retains fixed sector markers when appending chapters and clears them for a new project', () => {
    const store = useProjectStore.getState()
    store.setImported(imported('first.mp4', 1_000))
    const markers = { s1: { lat: 30.001, lon: 106.001 }, s2: { lat: 30.002, lon: 106.002 } }
    store.setSectorTiming(markers)
    store.updateImportedClips(imported('first.mp4', 2_000, 2))
    expect(useProjectStore.getState().sectorTiming).toEqual(markers)
    store.setImported(imported('second.mp4', 1_000))
    expect(useProjectStore.getState().sectorTiming).toEqual({ s1: null, s2: null })
  })
  it('changes for replacements even when both projects start with the same clip path', () => {
    const first = imported('same.mp4', 1_000)
    const second = imported('same.mp4', 2_000)
    useProjectStore.getState().setImported(first)
    const firstGeneration = useProjectStore.getState().projectGeneration

    useProjectStore.getState().setImported(second)

    expect(useProjectStore.getState().projectGeneration).toBe(firstGeneration + 1)
  })

  it('stays stable when clips are appended to the current project', () => {
    useProjectStore.getState().setImported(imported('first.mp4', 1_000))
    const generation = useProjectStore.getState().projectGeneration

    useProjectStore.getState().updateImportedClips(imported('first.mp4', 2_000, 2))

    expect(useProjectStore.getState().projectGeneration).toBe(generation)
  })
})

describe('ignored (manually deleted) crossings', () => {
  it('marks and restores a crossing by its raw index', () => {
    useProjectStore.getState().ignoreCrossing(2)
    expect(useProjectStore.getState().ignoredCrossings).toEqual({ '2': true })

    useProjectStore.getState().restoreCrossing(2)
    expect(useProjectStore.getState().ignoredCrossings).toEqual({})
  })

  it('clears ignored crossings (and nudge adjustments) when startFinish changes', () => {
    useProjectStore.getState().nudgeCrossing(0, 500)
    useProjectStore.getState().ignoreCrossing(1)

    useProjectStore.getState().setStartFinish({ lat: 1, lon: 2 })

    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({})
    expect(useProjectStore.getState().ignoredCrossings).toEqual({})
  })

  it('also clears ignored crossings and nudge adjustments when the detection radius changes', () => {
    // A different radius can reshuffle the RAW detection order those are keyed by -- stale entries
    // must not silently apply to a different lap after the radius changes.
    useProjectStore.getState().nudgeCrossing(0, 500)
    useProjectStore.getState().ignoreCrossing(1)

    useProjectStore.getState().setStartFinishRadiusM(10)

    expect(useProjectStore.getState().startFinishRadiusM).toBe(10)
    expect(useProjectStore.getState().crossingAdjustmentsMs).toEqual({})
    expect(useProjectStore.getState().ignoredCrossings).toEqual({})
  })
})
