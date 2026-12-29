import type { TelemetrySample, LatLon, TimingLine, CrossingAdjustments, CrossingIgnoreSet, LapExclusionSet } from '../types'
import { excludedLapNumbers as resolveExclusions } from './lapSelection'
import { findBracketIndex } from './interpolate'
import { canConnectGpsSamples, distanceMeters, isGpsRangeContinuous } from './gpsContinuity'
export { distanceMeters } from './gpsContinuity'

// Re-exported for existing call sites -- canonical definitions live in shared/types.ts since both
// are persisted in ProjectPayload/the project file schema, not just used by lap detection.
export type { LatLon, CrossingAdjustments, CrossingIgnoreSet }

export function sameTimingLine(a: TimingLine | null, b: TimingLine | null): boolean {
  return a === b || (!!a && !!b && a.lat === b.lat && a.lon === b.lon &&
    a.headingDeg === b.headingDeg && !!a.interpolate === !!b.interpolate)
}

export interface LapHistoryEntry {
  lapNumber: number
  timeMs: number
  /** True if this is (tied for) the fastest completed lap so far. */
  isBest: boolean
}

export interface LapState {
  /** Manual results decision, separate from whether the GPS can be calculated. */
  currentLapExcluded?: boolean
  /** False when a gap/jump makes the current automatic lap incomplete. */
  currentLapValid?: boolean
  /** 1-indexed, the lap currently in progress at the queried time. Setting the start/finish point
   * and immediately crossing it starts Lap 1 -- it does not jump straight to Lap 2. */
  lapNumber: number
  currentLapElapsedMs: number
  /** Duration of the most recently *completed* lap (null until one full lap has been finished). */
  lastLapMs: number | null
  bestLapMs: number | null
  /** True if the lap that just completed is a new (or tied) session-best -- drives the "new fastest lap" flash. */
  isNewBest: boolean
  /** Most recently completed laps, newest first, for an on-widget lap history list. */
  history: LapHistoryEntry[]
}

/** Default start/finish detection radius, meters -- overridable per-project via
 *  ProjectPayload.startFinishRadiusM (see shared/types.ts) since how close a track's OWN layout
 *  passes near the line, and GPS accuracy, both vary a lot by track/session. */
export const DEFAULT_THRESHOLD_METERS = 15
const DEFAULT_MIN_LAP_MS = 10000
// Raised from an earlier cap of 5 to comfortably cover the F1-style timing tower's configurable
// row count (property panel caps that at 20) -- cheap either way, this loop is O(min(laps, cap)).
const MAX_HISTORY_ENTRIES = 50

/** Nearest raw sample's lat/lon to video time `cts` -- precise enough for marking a start/finish line by scrubbing to the crossing frame. */
export function nearestLatLon(samples: TelemetrySample[], cts: number): LatLon | null {
  if (samples.length === 0 || !Number.isFinite(cts)) return null
  const i = findBracketIndex(samples, cts)
  const j = Math.min(i + 1, samples.length - 1)
  if (cts < samples[0].cts || cts > samples[samples.length - 1].cts) return null
  if (cts !== samples[i].cts && i !== j && !canConnectGpsSamples(samples[i], samples[j])) return null
  const chosen = Math.abs(samples[j].cts - cts) < Math.abs(samples[i].cts - cts) ? j : i
  return { lat: samples[chosen].lat, lon: samples[chosen].lon }
}

/** Applies manual per-crossing nudges on top of the raw detected crossings, clamping each adjusted
 *  value so it can never cross past its own neighbor's ORIGINAL (pre-adjustment) position -- a
 *  nudge is meant to correct a few frames of detection noise, not reorder laps. Pure post-process
 *  step, kept separate from the detection loop itself so the loop's own minLapMs gap logic always
 *  runs against the real, unadjusted samples. */
function applyCrossingAdjustments(rawCrossings: number[], adjustments: CrossingAdjustments): number[] {
  if (Object.keys(adjustments).length === 0) return rawCrossings

  const adjusted = rawCrossings.map((cts, i) => cts + (adjustments[String(i)] ?? 0))
  for (let i = 0; i < adjusted.length; i++) {
    const lowerBound = i > 0 ? adjusted[i - 1] + 1 : -Infinity
    const upperBound = i < rawCrossings.length - 1 ? rawCrossings[i + 1] - 1 : Infinity
    adjusted[i] = Math.min(Math.max(adjusted[i], lowerBound), upperBound)
  }
  return adjusted
}

interface LinePass {
  cts: number
  distance: number
  index: number
  before: number
  after: number
  east: number
  north: number
}

function movingPass(samples: TelemetrySample[], i: number, scale: number, distance: number): LinePass | null {
  const p = samples[i]
  if (p.speed2D < 0.75) return null
  // Stay inside the current GPS segment. A short chord near the marker can
  // establish travel through a bend even when the larger chord turns back.
  for (const window of p.speed2D < 1 ? [1000] : [600, 300, 150]) {
    let left = i, right = i
    while (left > 0 && (left === i || p.cts - samples[left - 1].cts <= window)
      && canConnectGpsSamples(samples[left - 1], samples[left])) left--
    while (right + 1 < samples.length && (right === i || samples[right + 1].cts - p.cts <= window)
      && canConnectGpsSamples(samples[right], samples[right + 1])) right++
    if (left === i || right === i) return null
    const a = samples[left], b = samples[right]
    const approach = distanceMeters(a, p), departure = distanceMeters(p, b)
    const travel = distanceMeters(a, b)
    if (Math.min(approach, departure) < 0.5) return null
    if (travel ** 2 <= approach ** 2 + departure ** 2) continue
    const expected = (a.speed2D + 2 * p.speed2D + b.speed2D) / 4 * (b.cts - a.cts) / 1000
    if (travel < Math.max(1, expected * 0.25) || travel > 2 * expected + 2) continue
    if (p.speed2D < 1 && (Math.min(a.speed2D, b.speed2D) < 0.75 || Math.abs(travel - expected) > expected * 0.35)) continue

    const east = (b.lon - a.lon) * scale, north = b.lat - a.lat
    const length = Math.hypot(east, north)
    if (!length) continue
    return { cts: p.cts, distance, index: i, before: left, after: right, east: east / length, north: north / length }
  }
  return null
}

/** The user can lock a direction from a moving fix close to the line. No
 * heading is inferred while parked, outside the radius or across a GPS gap. */
export function crossingHeadingAt(samples: TelemetrySample[], line: LatLon, radius: number, cts: number): number | null {
  const position = nearestLatLon(samples, cts)
  if (!position || distanceMeters(position, line) > radius) return null
  const i = findBracketIndex(samples, cts)
  const index = i + 1 < samples.length && samples[i + 1].cts - cts < cts - samples[i].cts ? i + 1 : i
  const pass = movingPass(samples, index, Math.cos(line.lat * Math.PI / 180), distanceMeters(position, line))
  return pass ? (Math.atan2(pass.east, pass.north) * 180 / Math.PI + 360) % 360 : null
}

// Use the closest pass in the prevailing direction. When there is no majority
// (e.g. just two opposing passes), prefer the pass nearest the user's marker.
function timingLineNormal(passes: LinePass[]): LinePass {
  let east = 0, north = 0
  for (const p of passes) {
    east += p.east
    north += p.north
  }
  const magnitude = Math.hypot(east, north)
  const aligned = passes.filter(p => p.east * east + p.north * north > magnitude * 0.5)
  const candidates = aligned.length > passes.length / 2 ? aligned : passes
  return candidates.reduce((best, p) => p.distance < best.distance ? p : best)
}

interface CrossingTime {
  rawCts: number
  crossingCts: number
}

export const MAX_CROSSING_FIX_GAP_MS = 500

/** Resolve a forward zero of the signed distance to the timing line. Limit
 * interpolation to adjacent reliable fixes near this visit. Keep the original
 * sample identity for edits even if the line normal changes on append. */
function crossingTime(samples: TelemetrySample[], pass: LinePass, side: (p: LatLon) => number): number {
  if (side(samples[pass.index]) === 0) return pass.cts
  let best: number | undefined
  for (let i = pass.index - 1; i <= pass.index; i++) {
    const a = samples[i], b = samples[i + 1]
    const x = side(a), y = side(b)
    if (x > 0 || y < 0 || y <= x || b.cts - a.cts > MAX_CROSSING_FIX_GAP_MS) continue
    // Reject a noisy jump or a glancing contact without credible forward motion.
    const projected = (y - x) * 111195
    const expected = (a.speed2D + b.speed2D) * (b.cts - a.cts) / 2000
    if (projected < expected * 0.25 || projected > expected * 2 + 0.5) continue
    const t = a.cts - x / (y - x) * (b.cts - a.cts)
    if (best === undefined || Math.abs(t - pass.cts) < Math.abs(best - pass.cts)) best = t
  }
  return best ?? pass.cts
}

function detectPasses(samples: TelemetrySample[], startFinish: TimingLine, thresholdMeters: number, minLapMs: number): CrossingTime[] {
  const distances = samples.map(s => distanceMeters(s, startFinish))
  const scale = Math.cos(startFinish.lat * Math.PI / 180)
  const passes: LinePass[] = []
  let visit: LinePass | null = null
  for (let i = 1; i < samples.length - 1; i++) {
    const d = distances[i]
    if (d > thresholdMeters) {
      // Do not rearm on a timer: even a long wait inside the radius is one visit.
      if (visit) passes.push(visit)
      visit = null
      continue
    }
    if (d > distances[i - 1] || d > distances[i + 1] || (visit && d >= visit.distance)) continue
    const pass = movingPass(samples, i, scale, d)
    if (pass) visit = pass
  }
  if (visit) passes.push(visit)
  if (!passes.length) return []

  const heading = startFinish.headingDeg
  const normal = heading === undefined ? timingLineNormal(passes)
    : { east: Math.sin(heading * Math.PI / 180), north: Math.cos(heading * Math.PI / 180) }
  const side = (p: LatLon) => (p.lon - startFinish.lon) * scale * normal.east + (p.lat - startFinish.lat) * normal.north
  const crossings: CrossingTime[] = []
  let last = -Infinity
  for (const pass of passes) {
    // Allow curvature and GPS scatter, but reject transverse and wrong-way traffic.
    if (pass.east * normal.east + pass.north * normal.north < 0.5) continue
    if (side(samples[pass.before]) >= 0 || side(samples[pass.after]) <= 0) continue
    const crossingCts = startFinish.interpolate ? crossingTime(samples, pass, side) : pass.cts
    if (crossingCts - last < minLapMs) continue
    crossings.push({ rawCts: pass.cts, crossingCts })
    last = crossingCts
  }
  return crossings
}

export function crossingReferences(samples: TelemetrySample[], marker: TimingLine, radius: number): number[] {
  return detectPasses(samples, marker, radius, DEFAULT_MIN_LAP_MS).map(p => p.rawCts)
}

/** Raw indices are local to a detection run. Match only unchanged GPS fixes
 * when opening a project or re-evaluating a timeline after adding chapters. */
export function remapCrossingEdits(
  previous: number[], current: number[], adjustments: CrossingAdjustments, ignored: CrossingIgnoreSet
): { crossingAdjustmentsMs: CrossingAdjustments; ignoredCrossings: CrossingIgnoreSet } {
  if (previous.length === current.length && previous.every((time, i) => time === current[i])) {
    return { crossingAdjustmentsMs: adjustments, ignoredCrossings: ignored }
  }
  const indices = new Map(current.map((time, i) => [time, i]))
  function remap<T>(edits: Record<string, T>): Record<string, T> {
    const result: Record<string, T> = {}
    for (const [key, value] of Object.entries(edits)) {
      const index = indices.get(previous[Number(key)])
      if (index !== undefined) result[String(index)] = value
    }
    return result
  }
  return { crossingAdjustmentsMs: remap(adjustments), ignoredCrossings: remap(ignored) }
}

/** Reproduce pre-continuity raw indices only for projects without saved reference
 * times. Even a spurious stationary fix used to consume an index in those files. */
export function legacyLapCrossingsForMigration(samples: TelemetrySample[], startFinish: TimingLine, thresholdMeters: number): number[] {
  const distances = samples.map(s => distanceMeters(s, startFinish))
  const crossings: number[] = []
  let last = -Infinity
  for (let i = 1; i < samples.length - 1; i++) {
    const d = distances[i]
    if (d <= thresholdMeters && d <= distances[i - 1] && d <= distances[i + 1] && samples[i].cts - last >= DEFAULT_MIN_LAP_MS) {
      last = samples[i].cts
      crossings.push(last)
    }
  }
  return crossings
}

export interface DetectedCrossing extends CrossingTime {
  /** Nudge-adjusted video time, ms (see CrossingAdjustments). */
  cts: number
  /** Stable identity for this crossing: its index in the RAW, unadjusted detection order. This is
   *  what CrossingAdjustments/CrossingIgnoreSet are keyed by -- stable as long as the underlying
   *  samples/startFinish/thresholdMeters/minLapMs don't change, regardless of which OTHER
   *  crossings have since been nudged or manually deleted. */
  rawIndex: number
  /** True if the user manually deleted this crossing (a false lap) -- excluded from
   *  detectLapCrossings' own return value, but still reported here so a UI can show/restore it. */
  ignored: boolean
}

/** Like detectLapCrossings, but reports EVERY detected crossing (including manually-deleted ones)
 *  together with its stable rawIndex, for a UI that needs to let the user delete/restore a
 *  specific one -- see Timeline.tsx. Every other consumer (lap timing, widgets, export) wants the
 *  plain filtered list and should keep using detectLapCrossings. */
export function detectLapCrossingsDetailed(
  samples: TelemetrySample[],
  startFinish: TimingLine,
  thresholdMeters = DEFAULT_THRESHOLD_METERS,
  minLapMs = DEFAULT_MIN_LAP_MS,
  adjustments: CrossingAdjustments = {},
  ignoredCrossings: CrossingIgnoreSet = {}
): DetectedCrossing[] {
  const passes = detectPasses(samples, startFinish, thresholdMeters, minLapMs)
  const adjusted = applyCrossingAdjustments(passes.map(p => p.crossingCts), adjustments)
  return adjusted.map((cts, rawIndex) => ({ ...passes[rawIndex], cts, rawIndex, ignored: Boolean(ignoredCrossings[String(rawIndex)]) }))
}

/**
 * `adjustments` applies manual per-crossing time corrections (see CrossingAdjustments) after
 * detection; `ignoredCrossings` then drops any crossing the user manually marked as a false lap
 * (see CrossingIgnoreSet) -- both keyed by the same raw detection-order index (DetectedCrossing.rawIndex).
 */
export function detectLapCrossings(
  samples: TelemetrySample[],
  startFinish: TimingLine,
  thresholdMeters = DEFAULT_THRESHOLD_METERS,
  minLapMs = DEFAULT_MIN_LAP_MS,
  adjustments: CrossingAdjustments = {},
  ignoredCrossings: CrossingIgnoreSet = {}
): number[] {
  return detectLapCrossingsDetailed(samples, startFinish, thresholdMeters, minLapMs, adjustments, ignoredCrossings)
    .filter((c) => !c.ignored)
    .map((c) => c.cts)
}

/** Lap durations between consecutive crossings; the out-lap before the first crossing is excluded. */
export function lapTimesFromCrossings(crossings: number[]): number[]
export function lapTimesFromCrossings(crossings: number[], samples: TelemetrySample[] | undefined, excluded?: ReadonlySet<number>): (number | null)[]
export function lapTimesFromCrossings(crossings: number[], samples?: TelemetrySample[], excluded?: ReadonlySet<number>): (number | null)[] {
  const laps: (number | null)[] = []
  for (let i = 1; i < crossings.length; i++) {
    laps.push(!excluded?.has(i) && (!samples || isGpsRangeContinuous(samples, crossings[i - 1], crossings[i]))
      ? crossings[i] - crossings[i - 1] : null)
  }
  return laps
}

/**
 * Resolves which lap is in progress at `cts` and its running/last/best/history, given precomputed
 * crossings. Numbering: the first crossing (whether reached naturally or created by the user
 * scrubbing to the line and marking it) starts Lap 1, not Lap 2 -- there is no separate untimed
 * "out lap" before it.
 */
export function getLapStateAt(crossings: number[], cts: number, samples?: TelemetrySample[], excluded?: ReadonlySet<number>): LapState {
  let idx = -1
  for (let i = 0; i < crossings.length; i++) {
    if (crossings[i] <= cts) idx = i
    else break
  }

  const lapStartCts = idx >= 0 ? crossings[idx] : 0
  // Only laps completed by `cts` count -- using the full crossings array here would leak future
  // laps into "best"/"last"/history while scrubbing earlier in the video than they occurred.
  const lapTimes = lapTimesFromCrossings(crossings.slice(0, idx + 1), samples, excluded)
  const validTimes = lapTimes.filter((time): time is number => time !== null)

  const bestLapMs = validTimes.length > 0 ? Math.min(...validTimes) : null
  const lastLapMs = lapTimes.length > 0 ? lapTimes[lapTimes.length - 1] : null
  const isNewBest = lastLapMs !== null && bestLapMs !== null && lastLapMs === bestLapMs

  const history: LapHistoryEntry[] = []
  for (let i = lapTimes.length - 1; i >= 0 && history.length < MAX_HISTORY_ENTRIES; i--) {
    const timeMs = lapTimes[i]
    if (timeMs !== null) history.push({ lapNumber: i + 1, timeMs, isBest: bestLapMs !== null && timeMs === bestLapMs })
  }

  return {
    currentLapExcluded: idx >= 0 && excluded?.has(idx + 1) === true,
    currentLapValid: !samples || isGpsRangeContinuous(samples, lapStartCts, cts),
    lapNumber: Math.max(1, idx + 1),
    currentLapElapsedMs: Math.max(0, cts - lapStartCts),
    lastLapMs,
    bestLapMs,
    isNewBest,
    history
  }
}

export interface LapRange {
  lapNumber: number
  startCts: number
  endCts: number
  timeMs: number
}

/** The single fastest COMPLETED lap across the whole session (not "as of" any particular query time
 *  -- unlike getLapStateAt's bestLapMs, this is meant for one-shot actions like "jump to it" or
 *  "export it", which should always target the session's real best lap regardless of where the
 *  video happens to be scrubbed to right now). Null if fewer than one full lap exists. */
export function fastestLapRange(crossings: number[], samples?: TelemetrySample[], excluded?: ReadonlySet<number>): LapRange | null {
  const lapTimes = lapTimesFromCrossings(crossings, samples, excluded)
  if (lapTimes.length === 0) return null

  let bestIndex = -1
  for (let i = 0; i < lapTimes.length; i++) {
    const time = lapTimes[i]
    if (time !== null && (bestIndex < 0 || time < lapTimes[bestIndex]!)) bestIndex = i
  }
  if (bestIndex < 0) return null

  return {
    lapNumber: bestIndex + 1,
    startCts: crossings[bestIndex],
    endCts: crossings[bestIndex + 1],
    timeMs: lapTimes[bestIndex]!
  }
}

/** One detection snapshot for results consumers in the editor, export and Workers. */
export function detectLapTiming(
  samples: TelemetrySample[], startFinish: TimingLine, thresholdMeters = DEFAULT_THRESHOLD_METERS,
  adjustments: CrossingAdjustments = {}, ignored: CrossingIgnoreSet = {}, exclusions: LapExclusionSet = {}
): { crossings: number[]; excludedLapNumbers: ReadonlySet<number> } {
  const detailed = detectLapCrossingsDetailed(samples, startFinish, thresholdMeters, undefined, adjustments, ignored)
  return { crossings: detailed.filter((c) => !c.ignored).map((c) => c.cts), excludedLapNumbers: resolveExclusions(detailed, exclusions) }
}
