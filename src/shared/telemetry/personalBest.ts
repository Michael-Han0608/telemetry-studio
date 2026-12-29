import type { ProjectPayload, TelemetrySample } from '../types'
import type { BestLap } from '../project/bestHistory'
import type { Track } from '../project/tracks'
import { findBracketIndex } from './interpolate'
import { detectLapCrossingsDetailed, MAX_CROSSING_FIX_GAP_MS, sameTimingLine, type DetectedCrossing } from './laps'
import { excludedLapNumbers } from './lapSelection'
import { computeTrackTiming, type TrackTimingModel } from './trackTiming'
import { matchesForwardLap, recognizeTrack } from './trackRecognition'

export type BestInput = Pick<ProjectPayload, 'startFinish' | 'startFinishRadiusM' | 'sectorTiming' |
  'crossingAdjustmentsMs' | 'ignoredCrossings' | 'excludedLaps'> & { samples: TelemetrySample[]; durationMs: number }

export function bestInput(project: Pick<ProjectPayload, 'imported' | Exclude<keyof BestInput, 'samples' | 'durationMs'>>): BestInput {
  const { startFinish, startFinishRadiusM, sectorTiming, crossingAdjustmentsMs, ignoredCrossings, excludedLaps } = project
  const { samples, videoDurationMs } = project.imported.telemetry
  return { samples, durationMs: videoDurationMs, startFinish, startFinishRadiusM, sectorTiming,
    crossingAdjustmentsMs, ignoredCrossings, excludedLaps }
}

export function sameBestLine(project: Pick<BestInput, 'startFinish' | 'startFinishRadiusM'>, track: Track): boolean {
  return sameTimingLine(project.startFinish, track.startFinish) && project.startFinishRadiusM === track.startFinishRadiusM
}

// A nudge may refine the time of this observed pass. Outside its two adjacent
// sample intervals we cannot establish that the edited endpoint still crosses here.
function supportedPass(samples: TelemetrySample[], pass: DetectedCrossing): boolean {
  if (pass.cts === pass.crossingCts) return true
  const i = findBracketIndex(samples, pass.rawCts)
  const neighbor = samples[pass.cts < pass.rawCts ? i - 1 : i + 1]
  if (!neighbor) return false
  const gap = Math.abs(neighbor.cts - pass.rawCts)
  return gap <= MAX_CROSSING_FIX_GAP_MS && Math.abs(pass.cts - pass.rawCts) <= gap
}

/** Call only for a unique GPS match. The preview can reuse the editor's exact timing model. */
export function sessionBest(input: BestInput, track: Track, current?: TrackTimingModel): BestLap | null {
  return eligibleLaps(input, track, current).next().value ?? null
}

/** Fastest first. PB reads one entry, historical reference selection can request every valid lap. */
export function* eligibleLaps(input: BestInput, track: Track, current?: TrackTimingModel): Generator<BestLap, void> {
  if (track.profile?.pending || !track.outline || !sameBestLine(input, track)) return
  const { samples, crossingAdjustmentsMs, ignoredCrossings } = input
  const details = detectLapCrossingsDetailed(samples, track.startFinish, track.startFinishRadiusM,
    undefined, crossingAdjustmentsMs, ignoredCrossings)
  const passes = details.filter(p => !p.ignored)
  const excluded = excludedLapNumbers(details, input.excludedLaps)
  const model = current ?? computeTrackTiming(samples, passes.map(p => p.cts), input.sectorTiming, excluded)
  if (model.error || !model.gates) return
  // A whole-session match does not vouch for every edited interval. In particular,
  // never accept a merged lap, shortcut or a parked lap solely on elapsed time.
  for (const curve of [...model.curves].sort((a, b) => a.totalTimeMs - b.totalTimeMs)) {
    const n = curve.lapNumber, start = passes[n - 1], end = passes[n]
    const lap = model.laps.find(l => l.lapNumber === n)
    if (!start || !end || excluded.has(n) || !lap?.completed || lap.reason || lap.longStopAt !== null ||
        start.cts !== lap.start || end.cts !== lap.end || start.cts < 0 || end.cts > input.durationMs ||
        !supportedPass(samples, start) || !supportedPass(samples, end)) continue
    const { s1, s2 } = lap
    if (s1 === null || s2 === null || !(lap.start < s1 && s1 < s2 && s2 < lap.end)) continue
    const circuit = computeTrackTiming(samples, [lap.start, lap.end])
    if (!circuit.curves.length || !matchesForwardLap(track.outline, circuit.route)) continue
    yield {
      lapNumber: n, timeMs: lap.end - lap.start, startMs: lap.start,
      sectorsMs: [s1 - lap.start, s2 - s1, lap.end - s2],
      gatesM: [model.gates.s1.distanceM, model.gates.s2.distanceM],
      manual: [model.gates.s1.manual, model.gates.s2.manual],
      correctionsMs: [start.cts - start.crossingCts, end.cts - end.crossingCts],
      ignored: details.length - passes.length, excluded: excluded.size
    }
  }
}

export interface TheoreticalLap {
  timeMs: number
  gainMs: number
  lapCount: number
  sectors: { lapNumber: number; timeMs: number; gainMs: number }[]
}

/** The editor supplies its unique GPS match and current fixed gates. Only real
 * laps from this recording can contribute, even with a historical ghost active. */
export function sessionPerformance(input: BestInput, match: Track | undefined, model: TrackTimingModel) {
  if (!match) return null
  const laps = [...eligibleLaps(input, match, model)]
  const best = laps[0]
  if (!best) return null
  // A valid individual lap cannot vouch for the route used to place the gates.
  if (!match.outline || !matchesForwardLap(match.outline, model.route)) return { best, theoretical: null }

  const sectors = best.sectorsMs.map((actual, i) => {
    // Fastest full lap wins a tied split. Compare before rounding for display.
    const source = laps.reduce((a, b) => b.sectorsMs[i] < a.sectorsMs[i] ? b : a)
    const timeMs = source.sectorsMs[i]
    return { lapNumber: source.lapNumber, timeMs, gainMs: actual - timeMs }
  })
  const gainMs = sectors.reduce((sum, sector) => sum + sector.gainMs, 0)
  const theoretical: TheoreticalLap = { timeMs: best.timeMs - gainMs, gainMs, lapCount: laps.length, sectors }
  return { best, theoretical }
}

export function verifiedBest(input: BestInput, tracks: Track[]) {
  if (!input.startFinish || !tracks.some(t => t.outline && sameBestLine(input, t))) return null
  const match = recognizeTrack(input.samples, tracks)
  if (match.kind !== 'match') return null
  const eligible = [...eligibleLaps(input, tracks.find(t => t.name === match.name)!)]
  if (!eligible.length) return null
  const laps = eligible.map(({ lapNumber, startMs, timeMs }) => ({ lapNumber, startMs, timeMs }))
    .sort((a, b) => a.lapNumber - b.lapNumber)
  return { name: match.name, lap: eligible[0], laps }
}
