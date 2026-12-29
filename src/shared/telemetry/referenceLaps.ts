import type { Track } from '../project/tracks'
import { detectLapTiming } from './laps'
import { eligibleLaps, sameBestLine, type BestInput } from './personalBest'
import { computeTrackTiming, mapLap } from './trackTiming'
import { matchesForwardLap, recognizeTrack } from './trackRecognition'

/** Reconstruct both sessions independently, then project the historical GPS fixes
 * in travel order onto the CURRENT distance axis, including its actual gates. */
export function alignReferenceLaps(current: BestInput, source: BestInput, tracks: Track[]) {
  const here = recognizeTrack(current.samples, tracks)
  const there = recognizeTrack(source.samples, tracks)
  if (here.kind !== 'match' || there.kind !== 'match' || here.name !== there.name) return { kind: 'layout' } as const
  const track = tracks.find(t => t.name === here.name)!
  if (!sameBestLine(current, track) || !sameBestLine(source, track)) return { kind: 'line' } as const
  const { samples, startFinishRadiusM, crossingAdjustmentsMs, ignoredCrossings, excludedLaps } = current
  const detected = detectLapTiming(samples, track.startFinish, startFinishRadiusM, crossingAdjustmentsMs, ignoredCrossings, excludedLaps)
  const model = computeTrackTiming(samples, detected.crossings, current.sectorTiming, detected.excludedLapNumbers)
  const eligible = Array.from(eligibleLaps(current, track, model), lap => lap.lapNumber)
  const { geometry, gates } = model
  if (!eligible.length || !geometry || !gates || !matchesForwardLap(track.outline!, model.route)) return { kind: 'current' } as const
  const valid = [...eligibleLaps(source, track)]
  const laps = valid.flatMap(lap => {
    const timing = mapLap(source.samples, lap.lapNumber, lap.startMs, lap.startMs + lap.timeMs, true, geometry, gates)
    const { start, end, s1, s2 } = timing
    if (timing.reason || timing.longStopAt !== null || s1 === null || s2 === null ||
      !(start < s1 && s1 < s2 && s2 < end)) return []
    return [{ lap, timing }]
  })
  if (!laps.length) return { kind: 'ineligible' } as const
  return { kind: 'ok', track: here.name, eligible, laps, best: valid[0] } as const
}
