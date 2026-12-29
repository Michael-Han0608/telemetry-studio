import type { LatLon, TelemetrySample } from '../types'
import { distanceMeters, GPS_MOTION_LIMITS } from './gpsContinuity'
import { detectLapTiming } from './laps'
import { computeTrackTiming } from './trackTiming'
import type { Track } from '../project/tracks'

export const OUTLINE_SIZE = 128
type Outline = { lengthM: number; points: LatLon[] }
export type Recognition =
  | { kind: 'match'; name: string; laps: number }
  | { kind: 'legacy' | 'insufficient' | 'ambiguous' | 'reverse' | 'unknown' | 'unavailable' }

export function trackOutline(route: LatLon[]): Outline {
  const distances = [0]
  for (let i = 1; i < route.length; i++) {
    distances.push(distances[i - 1] + distanceMeters(route[i - 1], route[i]))
  }
  const lengthM = distances[distances.length - 1]
  if (!(lengthM >= 50)) throw new Error('Incomplete track')
  // Equidistant samples in travel order, with no timestamps, video or speed data.
  let end = 1
  const points = Array.from({ length: OUTLINE_SIZE }, (_, i) => {
    const d = lengthM * i / OUTLINE_SIZE
    while (distances[end] < d || distances[end] === distances[end - 1]) end++
    const f = (d - distances[end - 1]) / (distances[end] - distances[end - 1])
    const a = route[end - 1], b = route[end]
    return { lat: a.lat + f * (b.lat - a.lat), lon: a.lon + f * (b.lon - a.lon) }
  })
  return { lengthM, points }
}

// Match in absolute GPS coordinates, in both travel orders. Do not translate,
// rotate or search for a best start point: those can hide a different layout.
function compare(a: Outline, b: Outline, reverse: boolean) {
  const tolerance = GPS_MOTION_LIMITS.positionToleranceM
  let sum = 0, worst = 0
  for (let i = 0; i < OUTLINE_SIZE; i++) {
    const j = reverse ? (OUTLINE_SIZE - i) % OUTLINE_SIZE : i
    const error = distanceMeters(a.points[i], b.points[j])
    worst = Math.max(worst, error)
    sum += error * error
  }
  const rms = Math.sqrt(sum / OUTLINE_SIZE)
  const lengthError = Math.abs(a.lengthM - b.lengthM) / a.lengthM
  // A looser envelope is a veto only. A second plausible layout prevents
  // automatic selection even if its mean distance is slightly worse.
  if (lengthError > .10 || rms > tolerance || worst > 3 * tolerance) return 'different'
  if (lengthError > .05 || rms > tolerance * 2 / 3 || worst > 2 * tolerance) return 'possible'
  return 'close'
}

export function matchesForwardLap(outline: Outline, route: LatLon[]): boolean {
  const shape = trackOutline(route)
  return compare(outline, shape, false) === 'close' && compare(outline, shape, true) === 'different'
}

export function trackHeading(track: Track, outline: Outline): number {
  return track.startFinish.headingDeg ?? measuredHeading(track, outline)
}

export function measuredHeading(track: Track, outline: Outline): number {
  const stride = Math.max(1, Math.min(OUTLINE_SIZE / 8, Math.ceil(track.startFinishRadiusM * OUTLINE_SIZE / outline.lengthM)))
  const before = outline.points[OUTLINE_SIZE - stride], after = outline.points[stride]
  const tangent = Math.atan2((after.lon - before.lon) * Math.cos(track.startFinish.lat * Math.PI / 180),
    after.lat - before.lat) * 180 / Math.PI
  return (tangent + 360) % 360
}

export function recognizeTrack(samples: TelemetrySample[], tracks: Track[]): Recognition {
  if (!samples.length) return { kind: 'insufficient' }
  if (!tracks.some(track => track.outline)) return { kind: 'legacy' }
  const matches: { name: string; laps: number }[] = []
  let reverse = false, uncertain = false, complete = false, near = false
  for (const track of tracks) {
    const { startFinish, startFinishRadiusM: radius, outline } = track
    if (!samples.some(p => distanceMeters(p, startFinish) <= radius)) continue
    near = true
    if (!outline) { uncertain = true; continue }
    // Ignore project-specific timing edits. Inspect both directions even
    // for locked lines so reverse and mixed sessions cannot look unambiguous.
    const { lat, lon, interpolate } = startFinish
    // Unlocked timing alone picks the majority direction and hides opposing passes.
    // Use the outline tangent at the finish to query both directions explicitly.
    const headingDeg = trackHeading(track, outline)
    const { crossings } = detectLapTiming(samples, { lat, lon, interpolate, headingDeg }, radius)
    const opposite = detectLapTiming(samples, { lat, lon, interpolate, headingDeg: (headingDeg + 180) % 360 }, radius)
    if (crossings.length && opposite.crossings.length) { uncertain = true; continue }
    const passes = crossings.length ? crossings : opposite.crossings
    let forward = 0, backward = 0, plausible = false, other = 0
    for (let i = 1; i < passes.length; i++) {
      const model = computeTrackTiming(samples, [passes[i - 1], passes[i]])
      const lap = model.laps[0]
      if (!model.gates || !lap?.completed || lap.reason || lap.longStopAt !== null) continue
      complete = true
      const shape = trackOutline(model.route)
      const f = compare(outline, shape, false), r = compare(outline, shape, true)
      if (f === 'close' && r === 'different') forward++
      else if (r === 'close' && f === 'different') backward++
      else if (f !== 'different' || r !== 'different') plausible = true
      else other++
    }
    if (backward) reverse = true
    if (forward === 0 && !plausible) continue
    if (!crossings.length || forward < 2 || backward || other || plausible) { uncertain = true; continue }
    const actual = detectLapTiming(samples, startFinish, radius)
    const checked = computeTrackTiming(samples, actual.crossings, track.sectorTiming)
    if (checked.error || checked.curves.length < 2) { uncertain = true; continue }
    // Unconfirmed routes still veto another plausible layout, even if manually selected.
    if (track.profile?.pending) { uncertain = true; continue }
    matches.push({ name: track.name, laps: forward })
  }
  if (matches.length > 1 || uncertain) return { kind: 'ambiguous' }
  if (matches.length === 1) return { kind: 'match', ...matches[0] }
  if (reverse) return { kind: 'reverse' }
  return { kind: near && !complete ? 'insufficient' : 'unknown' }
}
