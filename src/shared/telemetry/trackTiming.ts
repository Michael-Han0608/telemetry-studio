import type { LatLon, SectorMarker, SectorTimingSettings, TelemetrySample } from '../types'
import type { DeltaState, LapDistanceCurve } from './deltaTime'
import { canConnectGpsSamples, distanceMeters, GPS_MOTION_LIMITS, isGpsRangeContinuous } from './gpsContinuity'
import { crossingHeadingAt, nearestLatLon } from './laps'
import { findBracketIndex, projectCoordinates } from './interpolate'
import type { AlignedReference } from '../project/reference'
import { getSectorStateAt, type SectorBoundary, type SectorState } from './sectors'

export const DEFAULT_SECTOR_TIMING: SectorTimingSettings = { s1: null, s2: null }
const CORRIDOR_M = 30
const ROUTE_SPACING_M = 2
const STOP_SPEED_MPS = 1
const STOP_DURATION_MS = 10_000

interface RoutePoint extends LatLon { x: number; y: number; distance: number }
interface Route {
  points: RoutePoint[]
  length: number
  origin: LatLon
  project: (point: LatLon, lower?: number, upper?: number) => { distance: number; error: number } | null
}
export interface TimingGate extends SectorMarker { distanceM: number; manual: boolean }
export interface TimingLap {
  lapNumber: number
  start: number
  end: number
  completed: boolean
  validUntil: number
  reason: 'gps-gap' | 'off-route' | 'incomplete-circuit' | null
  excluded: boolean
  /** Advisory only: slow/stopped for 10 seconds is not an automatic results decision. */
  longStopAt: number | null
  times: number[]
  distances: number[]
  s1: number | null
  s2: number | null
}
export interface TrackTimingModel {
  crossings: number[]
  referenceLapNumber: number | null
  geometry?: Route
  route: LatLon[]
  routeLengthM: number
  gates: { s1: TimingGate; s2: TimingGate } | null
  error: string | null
  laps: TimingLap[]
  boundaries: SectorBoundary[]
  curves: LapDistanceCurve[]
  /** undefined follows session pace, null suspends comparison until the saved choice is verified. */
  reference?: AlignedReference | null
  projectGhost?: ReturnType<typeof projectCoordinates>
}

function positionAt(samples: TelemetrySample[], time: number): TelemetrySample | null {
  if (!samples.length || time < samples[0].cts || time > samples[samples.length - 1].cts) return null
  const i = findBracketIndex(samples, time)
  const a = samples[i]
  if (a.cts === time) return a
  const b = samples[i + 1]
  if (!b || !canConnectGpsSamples(a, b)) return null
  const f = (time - a.cts) / (b.cts - a.cts)
  return { ...a, cts: time, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f,
    speed2D: a.speed2D + (b.speed2D - a.speed2D) * f }
}

function lapSamples(samples: TelemetrySample[], start: number, end: number): TelemetrySample[] {
  const first = positionAt(samples, start)
  const last = positionAt(samples, end)
  if (!first || !last || end <= start) return []
  const result = [first]
  for (let i = findBracketIndex(samples, start) + 1; i < samples.length && samples[i].cts < end; i++) result.push(samples[i])
  result.push(last)
  return result
}

function stoppedAt(samples: TelemetrySample[]): number | null {
  let since: number | null = null
  for (let i = 1; i < samples.length; i++) {
    if (Math.max(samples[i - 1].speed2D, samples[i].speed2D) < STOP_SPEED_MPS) {
      since ??= samples[i - 1].cts
      if (samples[i].cts - since >= STOP_DURATION_MS) return since + STOP_DURATION_MS
    } else since = null
  }
  return null
}

function makeRoute(samples: TelemetrySample[]): Route | null {
  if (samples.length < 3) return null
  const origin = samples[0]
  const mx = Math.cos(origin.lat * Math.PI / 180) * Math.PI * 6371000 / 180
  const my = Math.PI * 6371000 / 180
  const xy = (p: LatLon): { x: number; y: number } => ({ x: (p.lon - origin.lon) * mx, y: (p.lat - origin.lat) * my })
  const points: RoutePoint[] = [{ ...origin, ...xy(origin), distance: 0 }]
  // Bound the reference geometry, avoiding an O(source samples squared) projection scan.
  for (let i = 1; i < samples.length; i++) {
    const previous = points[points.length - 1]
    const length = distanceMeters(previous, samples[i])
    if (length < ROUTE_SPACING_M && i < samples.length - 1) continue
    if (length <= 0) continue
    points.push({ ...samples[i], ...xy(samples[i]), distance: previous.distance + length })
  }
  const length = points[points.length - 1].distance
  if (length < 50 || distanceMeters(samples[0], samples[samples.length - 1]) > Math.max(30, length * 0.05)) return null
  const cells = new Map<string, number[]>()
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i]
    for (let x = Math.floor(Math.min(a.x, b.x) / CORRIDOR_M); x <= Math.floor(Math.max(a.x, b.x) / CORRIDOR_M); x++) {
      for (let y = Math.floor(Math.min(a.y, b.y) / CORRIDOR_M); y <= Math.floor(Math.max(a.y, b.y) / CORRIDOR_M); y++) {
        const key = `${x},${y}`
        const indices = cells.get(key) ?? []
        indices.push(i)
        cells.set(key, indices)
      }
    }
  }
  return {
    points, length, origin,
    project(point, lower = 0, upper = length) {
      const p = xy(point)
      const cx = Math.floor(p.x / CORRIDOR_M), cy = Math.floor(p.y / CORRIDOR_M)
      const candidates = new Set<number>()
      for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
        for (const i of cells.get(`${x},${y}`) ?? []) candidates.add(i)
      }
      let best: { distance: number; error: number } | null = null
      for (const i of candidates) {
        const a = points[i - 1], b = points[i]
        if (b.distance < lower || a.distance > upper) continue
        const dx = b.x - a.x, dy = b.y - a.y
        const fraction = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)))
        const distance = a.distance + fraction * (b.distance - a.distance)
        if (distance < lower || distance > upper) continue
        const error = Math.hypot(p.x - a.x - fraction * dx, p.y - a.y - fraction * dy)
        if (error <= CORRIDOR_M && (!best || error < best.error)) best = { distance, error }
      }
      return best
    }
  }
}

export function pointOnRoute(route: Route, distance: number): LatLon {
  for (let i = 1; i < route.points.length; i++) {
    const b = route.points[i], a = route.points[i - 1]
    if (b.distance < distance) continue
    const f = (distance - a.distance) / (b.distance - a.distance)
    return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f }
  }
  return route.points[route.points.length - 1]
}

export function anchorAt(route: Route, distance: number): NonNullable<SectorMarker['anchor']> {
  // Span several of the 2 m reference segments to reduce heading noise.
  const a = pointOnRoute(route, Math.max(0, distance - 4))
  const b = pointOnRoute(route, Math.min(route.length, distance + 4))
  return {
    progress: distance / route.length,
    headingDeg: (360 + Math.atan2((b.lon - a.lon) * Math.cos(route.origin.lat * Math.PI / 180),
      b.lat - a.lat) * 180 / Math.PI) % 360
  }
}

const AMBIGUOUS_MARKER = 'Sector position is ambiguous or inconsistent with this route. Set the markers again.'

function sameDirection(a: number, b: number): boolean {
  return Math.cos((a - b) * Math.PI / 180) > 0
}

function matchesAnchor(anchor: NonNullable<SectorMarker['anchor']>, distance: number, heading: number, length: number) {
  return Math.abs(distance - anchor.progress * length) <= CORRIDOR_M &&
    sameDirection(anchor.headingDeg, heading)
}

// Work with separate local minima, never a clipped point at a search boundary.
export function locateMarker(route: Route, marker: SectorMarker, movingStart: boolean, circularCorner = false) {
  const matches: { distance: number; error: number }[] = []
  const points = route.points
  // Project on each segment, retaining only local minima in along-track order.
  const projections = points.slice(1).map((b, i) => {
    const a = points[i]
    const x = (marker.lon - route.origin.lon) * Math.cos(route.origin.lat * Math.PI / 180) * Math.PI * 6371000 / 180
    const y = (marker.lat - route.origin.lat) * Math.PI * 6371000 / 180
    const dx = b.x - a.x, dy = b.y - a.y
    const f = Math.min(1, Math.max(0, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy)))
    return { distance: a.distance + f * (b.distance - a.distance), error: Math.hypot(x - a.x - f * dx, y - a.y - f * dy) }
  })
  for (const [i, p] of projections.entries()) {
    if (p.error > CORRIDOR_M || p.error > (projections[i - 1]?.error ?? Infinity) ||
        p.error > (projections[i + 1]?.error ?? Infinity)) continue
    if (marker.anchor) {
      const heading = anchorAt(route, p.distance).headingDeg
      // Progress belongs to the old origin. Direction is still geographic.
      if (movingStart ? !sameDirection(marker.anchor.headingDeg, heading)
        : !matchesAnchor(marker.anchor, p.distance, heading, route.length)) continue
    }
    matches.push(p)
  }
  matches.sort((a, b) => a.error - b.error)
  const first = matches[0]
  // A systematic offset can put a legacy coordinate directly on the wrong
  // straight. Without independent direction/progress, any distinct minimum
  // in the GPS corridor is a competitor, even if the nearest error is zero.
  if (!first) return null
  // Switching from nearest-fix to interpolated crossings can shift the
  // origin slightly within the same reference segment.
  const restored = movingStart && marker.anchor &&
    Math.abs(marker.anchor.progress * route.length - first.distance) < ROUTE_SPACING_M
  for (const p of matches) {
    if (Math.abs(p.distance - first.distance) < 5) continue
    // Corner arcs may wrap across a moved finish. An endpoint and a
    // projection within the same 5 m along the closed lap are one pass,
    // even when the endpoint is the closer fix. Sector gates stay linear.
    if (circularCorner && movingStart && marker.anchor &&
        route.length - Math.abs(p.distance - first.distance) < 5) continue
    // The cut in a closed lap can create a spurious minimum at distance 0
    // or length. Require improvement across the cut and, for sector
    // gates, agreement with the saved progress.
    if ((restored || (circularCorner && movingStart && marker.anchor)) && (
      (p.distance === 0 && route.length - first.distance <= CORRIDOR_M && projections.at(-1)!.error < p.error) ||
      (p.distance === route.length && first.distance <= CORRIDOR_M && projections[0].error < p.error)
    )) continue
    if (!marker.anchor || movingStart || p.error - first.error <= Math.max(2, 2 * first.error)) return null
  }
  return first
}

// Compare each return to the first pass on its own distance scale. Near
// the timing line the matching segment can be on either side of the seam.
function followsFirstPass(route: Route, firstLength: number, from: number, to: number): boolean {
  const { points } = route
  const start = points[from].distance, length = points[to].distance - start
  if (Math.abs(length - firstLength) > firstLength * .10) return false
  const tolerance = GPS_MOTION_LIMITS.positionToleranceM
  let missed = 0, squaredError = 0
  for (let i = from + 1; i <= to; i++) {
    const p = points[i], span = p.distance - points[i - 1].distance
    const target = (p.distance - start) * firstLength / length
    const errorAt = (d: number) => route.project(p, Math.max(0, d - CORRIDOR_M),
      Math.min(firstLength, d + CORRIDOR_M))?.error ?? CORRIDOR_M
    let error = errorAt(target)
    if (target < CORRIDOR_M) error = Math.min(error, errorAt(target + firstLength))
    if (target > firstLength - CORRIDOR_M) error = Math.min(error, errorAt(target - firstLength))
    // Weight by travelled metres so slow sections cannot hide a different
    // lobe. Require 95% coverage per pass and at most one corridor of gaps.
    if (error > tolerance) missed += span
    if (missed > Math.min(length * .05, CORRIDOR_M)) return false
    squaredError += span * error * error
  }
  // Same close-match RMS limit as the saved GPS outline comparison.
  return Math.sqrt(squaredError / length) <= tolerance * 2 / 3
}

// A second visit near the line alone may be a legitimate false crossing.
// Divide only at observed local returns and require every pass to agree.
function repeatedCircuit(route: Route): boolean {
  const { points, length } = route
  if (length < 100) return false
  const returns: number[] = []
  for (let i = 1; i + 1 < points.length; i++) {
    const p = points[i]
    if (p.distance < 50 || length - p.distance < 50) continue
    const error = distanceMeters(p, route.origin)
    if (error <= CORRIDOR_M && error <= distanceMeters(points[i - 1], route.origin) &&
        error <= distanceMeters(points[i + 1], route.origin)) returns.push(i)
  }
  for (const [index, first] of returns.entries()) {
    const firstLength = points[first].distance, copies = Math.round(length / firstLength)
    if (copies < 2 || copies > returns.length - index + 1) continue
    const average = length / copies
    if (Math.abs(firstLength - average) > average * .05) continue
    let from = first, cursor = index
    for (let pass = 2; pass <= copies; pass++) {
      let to = points.length - 1
      if (pass < copies) {
        const expected = average * pass
        // Scan forward once, using a distinct observed return for each pass.
        if (++cursor >= returns.length) break
        while (cursor + 1 < returns.length && Math.abs(points[returns[cursor + 1]].distance - expected) <
            Math.abs(points[returns[cursor]].distance - expected)) cursor++
        to = returns[cursor]
      }
      if (!followsFirstPass(route, firstLength, from, to)) break
      if (pass === copies) return true
      from = to
    }
  }
  return false
}

/** First arrival at a reference distance. Plateau GPS jitter never manufactures elapsed distance. */
function arrival(times: number[], distances: number[], target: number): number | null {
  if (!distances.length || target > distances[distances.length - 1]) return null
  let lo = 0, hi = distances.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (distances[mid] >= target) hi = mid
    else lo = mid + 1
  }
  if (lo === 0) return times[0]
  const a = distances[lo - 1], b = distances[lo]
  return times[lo - 1] + (times[lo] - times[lo - 1]) * (target - a) / (b - a)
}

export function mapLap(samples: TelemetrySample[], lapNumber: number, start: number, end: number,
  completed: boolean, route: Route, gates: { s1: TimingGate; s2: TimingGate }): TimingLap {
  const points = lapSamples(samples, start, end)
  const lap: TimingLap = { lapNumber, start, end, completed, validUntil: end, reason: null,
    excluded: false, longStopAt: stoppedAt(points), times: [], distances: [], s1: null, s2: null }
  if (points.length < 2) return { ...lap, validUntil: start, reason: 'gps-gap' }
  let previousDistance = 0
  lap.times.push(start)
  lap.distances.push(0)
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i]
    if (!canConnectGpsSamples(a, b)) { lap.validUntil = a.cts; lap.reason = 'gps-gap'; break }
    // Match nearby route segments in travel order. This prevents jumping to a parallel straight
    // or a later hairpin and never rescales the lap from its eventual total distance.
    const advance = Math.max(15, distanceMeters(a, b) * 3 + 5)
    const match = route.project(b, Math.max(0, previousDistance - 8), Math.min(route.length, previousDistance + advance))
    if (!match) { lap.validUntil = a.cts; lap.reason = 'off-route'; break }
    previousDistance = Math.max(previousDistance, match.distance)
    lap.times.push(b.cts)
    lap.distances.push(previousDistance)
  }
  if (completed && !lap.reason) {
    if (previousDistance < route.length - Math.max(12, route.length * 0.015)) lap.reason = 'incomplete-circuit'
    else lap.distances[lap.distances.length - 1] = route.length
  }
  lap.s1 = arrival(lap.times, lap.distances, gates.s1.distanceM)
  lap.s2 = arrival(lap.times, lap.distances, gates.s2.distanceM)
  return lap
}

/** A single project-wide position axis, fixed gates and eligible reference laps for BOTH widgets.
 * Geometry comes from the first continuous, moving, closed circuit and stays fixed when a faster
 * lap appears. With no external selection, comparisons use the fastest completed prior lap.
 */
export function computeTrackTiming(samples: TelemetrySample[], crossings: number[], settings = DEFAULT_SECTOR_TIMING,
  excluded?: ReadonlySet<number>, reference?: AlignedReference | null): TrackTimingModel {
  const model = buildTiming(samples, crossings, settings, excluded, false)
  if (reference !== undefined) model.reference = reference
  if (reference && model.geometry) model.projectGhost = projectCoordinates(samples)
  return model
}

/** Rebase fixed pins only. A unique direction-compatible projection and
 * valid S1/S2 order are required before either marker can be changed. */
export function relocateSectorTiming(samples: TelemetrySample[], crossings: number[], settings: SectorTimingSettings):
  { settings: SectorTimingSettings } | { error: string } {
  const model = buildTiming(samples, crossings, settings, undefined, true)
  if (!model.gates) return { error: model.error! }
  const relocate = (key: keyof SectorTimingSettings): SectorMarker | null => {
    const marker = settings[key]
    if (!marker) return null
    const anchor = model.gates![key].anchor!
    return { ...marker, anchor: { progress: anchor.progress, headingDeg: marker.anchor?.headingDeg ?? anchor.headingDeg } }
  }
  return { settings: { s1: relocate('s1'), s2: relocate('s2') } }
}

function buildTiming(samples: TelemetrySample[], crossings: number[], settings: SectorTimingSettings,
  excluded: ReadonlySet<number> | undefined, movingStart: boolean): TrackTimingModel {
  const model: TrackTimingModel = { crossings, referenceLapNumber: null, route: [], routeLengthM: 0,
    gates: null, error: null, laps: [], boundaries: [], curves: [] }
  let route: Route | null = null
  // Geometry is independent of results eligibility: toggling a lap must not move fixed sector
  // locations. Prefer a moving circuit, but permit an otherwise usable stopped circuit too.
  chooseRoute: for (const allowStop of [false, true]) {
    for (let i = 1; i < crossings.length; i++) {
      if (!isGpsRangeContinuous(samples, crossings[i - 1], crossings[i])) continue
      const points = lapSamples(samples, crossings[i - 1], crossings[i])
      if (!allowStop && stoppedAt(points) !== null) continue
      route = makeRoute(points)
      if (route && repeatedCircuit(route)) route = null
      if (route) { model.referenceLapNumber = i; break chooseRoute }
    }
  }
  if (!route) { model.error = 'A continuous, complete circuit is needed to establish fixed sector locations.'; return model }
  model.geometry = route
  model.route = route.points.map(({ lat, lon }) => ({ lat, lon }))
  model.routeLengthM = route.length
  let ambiguous = false
  const gate = (manual: SectorMarker | null, fraction: number): TimingGate | null => {
    const point = manual ?? pointOnRoute(route!, route!.length * fraction)
    const distance = manual ? locateMarker(route!, manual, movingStart)?.distance : route!.length * fraction
    if (distance === undefined) {
      if (route!.project(point)) ambiguous = true
      return null
    }
    return { lat: point.lat, lon: point.lon, distanceM: distance, manual: !!manual, anchor: anchorAt(route!, distance) }
  }
  const s1 = gate(settings.s1, 1 / 3), s2 = gate(settings.s2, 2 / 3)
  if (ambiguous) { model.error = AMBIGUOUS_MARKER; return model }
  if (!s1 || !s2) { model.error = 'A sector marker is more than 30 m from the reference circuit. Choose a point on the track.'; return model }
  if (s1.distanceM < 5 || s2.distanceM - s1.distanceM < 5 || route.length - s2.distanceM < 5) {
    model.error = 'Sector markers must follow the driving direction: start/finish → S1 → S2 → start/finish, at least 5 m apart.'
    return model
  }
  model.gates = { s1, s2 }
  if (movingStart) return model // Validation only. Compute lap results after the edit is committed.
  for (let i = 0; i < crossings.length; i++) {
    const start = crossings[i]
    const completed = i + 1 < crossings.length
    const end = completed ? crossings[i + 1] : samples[samples.length - 1]?.cts ?? start
    if (end <= start) continue
    const lap = mapLap(samples, i + 1, start, end, completed, route, model.gates)
    lap.excluded = excluded?.has(i + 1) === true
    model.laps.push(lap)
    const eligible = completed && !lap.reason && !lap.excluded && lap.s1 !== null && lap.s2 !== null
    model.boundaries.push({ lapNumber: i + 1, isOutLap: false, lapStartCts: start,
      s1Cts: lap.s1 ?? Infinity, s2Cts: lap.s2 ?? Infinity, lapEndCts: completed ? end : Infinity,
      complete: eligible, excluded: lap.excluded, validUntilCts: lap.validUntil })
    if (eligible) {
      model.curves.push({ lapNumber: i + 1, lapStartCts: start, lapEndCts: end,
        totalDistanceM: route.length, totalTimeMs: end - start,
        timeAtDistance: (distance) => (arrival(lap.times, lap.distances, Math.max(0, Math.min(route!.length, distance))) ?? end) - start })
    }
  }
  return model
}

export function trackDistanceAt(model: TrackTimingModel, cts: number): number | null {
  const lap = lapAt(model, cts)
  if (!lap || lap.reason || !lap.times.length || cts > lap.validUntil || lap.excluded) return null
  return lapDistanceAt(lap, cts)
}

function lapAt(model: TrackTimingModel, cts: number): TimingLap | undefined {
  return model.laps.find((lap) => cts >= lap.start && (cts < lap.end || (!lap.completed && cts === lap.end)))
}

function lapDistanceAt(lap: TimingLap, cts: number): number {
  let lo = 0, hi = lap.times.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lap.times[mid] <= cts) lo = mid
    else hi = mid - 1
  }
  let distance = lap.distances[lo]
  if (lo + 1 < lap.times.length) {
    const f = (cts - lap.times[lo]) / (lap.times[lo + 1] - lap.times[lo])
    distance += (lap.distances[lo + 1] - distance) * Math.max(0, Math.min(1, f))
  }
  return distance
}

export function markerCoordinate(value: number): string {
  return value.toFixed(7)
}

/** A playback time identifies a pass. Typed coordinates alone must resolve uniquely. */
export function planSectorEdit(samples: TelemetrySample[], model: TrackTimingModel, settings: SectorTimingSettings,
  key: keyof SectorTimingSettings, input: LatLon | number): { settings: SectorTimingSettings } | { error: string } {
  let marker: SectorMarker
  if (typeof input === 'number') {
    const point = nearestLatLon(samples, input)
    if (!point) return { error: 'No reliable GPS at the current frame. Choose a frame with GPS to set a marker.' }
    const lap = lapAt(model, input)
    const headingDeg = crossingHeadingAt(samples, point, CORRIDOR_M, input)
    marker = lap && lap.times.length && input <= lap.validUntil && headingDeg !== null
      ? { ...point, anchor: { headingDeg, progress: lapDistanceAt(lap, input) / model.routeLengthM } }
      : point
  } else {
    const shown = settings[key] ?? model.gates?.[key]
    const same = shown && Number(markerCoordinate(shown.lat)) === Number(markerCoordinate(input.lat)) &&
      Number(markerCoordinate(shown.lon)) === Number(markerCoordinate(input.lon))
    // Re-applying a manual pin must retain the full precision and source anchor.
    if (same && settings[key]) return { settings }
    if (same) {
      const { lat, lon, anchor } = shown
      return { settings: { ...settings, [key]: { lat, lon, anchor } } }
    }
    marker = { lat: input.lat, lon: input.lon }
  }
  const checked = computeTrackTiming(samples, model.crossings, { ...settings, [key]: marker })
  if (!checked.gates) return { error: checked.error! }
  const { lat, lon, anchor, distanceM } = checked.gates[key]
  // Even a unique nearest branch can be wrong if a small adjustment moved
  // the original branch just outside the corridor. Require an explicit pass.
  const previous = settings[key]
  if (typeof input !== 'number' && previous?.anchor && distanceMeters(previous, input) <= CORRIDOR_M &&
      !matchesAnchor(previous.anchor, distanceM, anchor!.headingDeg, checked.routeLengthM)) {
    return { error: AMBIGUOUS_MARKER }
  }
  return { settings: { ...settings, [key]: { lat, lon, anchor } } }
}

export function getTrackSectorStateAt(model: TrackTimingModel, cts: number): SectorState | null {
  const state = liveSectors(model, cts)
  if (state?.broadcast && model.reference !== undefined) state.broadcast.external = model.reference
  return state
}

function liveSectors(model: TrackTimingModel, cts: number): SectorState | null {
  // An ordinary running clock needs no sector geometry. Keep it resetting at real crossings
  // while waiting for the first usable circuit, without inventing S1/S2 results or a delta.
  if (model.error) return model.referenceLapNumber === null && model.crossings.length
    ? getSectorStateAt([], cts, model.crossings) : null
  const lap = lapAt(model, cts)
  if (lap && (cts > lap.validUntil || !lap.times.length)) {
    // The GPS comparison is unavailable, but detected crossings still provide an ordinary
    // running clock. Preserve completed valid results without exposing this invalid lap's splits.
    const completed = model.boundaries.filter((b) => b.complete !== false && b.lapEndCts <= cts)
    return { ...getSectorStateAt(completed, cts, model.crossings), currentLapExcluded: lap.excluded }
  }
  return getSectorStateAt(model.boundaries, cts, model.crossings)
}

/** Recap totals remain available even when the video ends in a stopped or GPS-invalid interval. */
export function getTrackSectorSummaryAt(model: TrackTimingModel, cts: number): SectorState | null {
  if (model.error) return null
  // Keep completed eligible results and currently valid partial checkpoints. Once an invalid
  // interval's validity expires, its earlier S1/S2 must not become the recap's sector bests.
  const summaryBoundaries = model.boundaries.filter((b) => b.complete !== false || cts <= (b.validUntilCts ?? Infinity))
  return getSectorStateAt(summaryBoundaries, cts, model.crossings)
}

export function getTrackDeltaStateAt(model: TrackTimingModel, cts: number): DeltaState {
  const empty: DeltaState = { deltaMs: null, baselineLapMs: null, predictedLapMs: null, ghostCts: null }
  if (model.error) return empty
  const lap = lapAt(model, cts)
  if (!lap || lap.excluded || cts > lap.validUntil || !lap.times.length) return empty
  if (model.reference !== undefined) {
    if (!model.reference?.eligible.includes(lap.lapNumber) || !model.geometry || !model.projectGhost) return empty
    const ref = model.reference.timing
    const distance = lapDistanceAt(lap, cts)
    const at = distance >= model.routeLengthM ? ref.end : arrival(ref.times, ref.distances, distance)
    if (at === null) return empty
    const elapsed = cts - lap.start, deltaMs = elapsed - (at - ref.start)
    const baselineLapMs = ref.end - ref.start
    const ghost = lapDistanceAt(ref, Math.min(ref.end, ref.start + elapsed))
    return { deltaMs, baselineLapMs, predictedLapMs: baselineLapMs + deltaMs, ghostCts: null,
      ghostPosition: model.projectGhost(pointOnRoute(model.geometry, ghost)) }
  }
  // Freeze the reference for the whole lap, including its S1/S2 results.
  const baseline = model.curves.filter((c) => c.lapEndCts <= lap.start)
    .reduce<LapDistanceCurve | null>((best, c) => !best || c.totalTimeMs < best.totalTimeMs ? c : best, null)
  if (!baseline) return empty
  const distance = lapDistanceAt(lap, cts)
  const elapsed = cts - lap.start
  const deltaMs = elapsed - baseline.timeAtDistance(distance)
  return { deltaMs, baselineLapMs: baseline.totalTimeMs, predictedLapMs: baseline.totalTimeMs + deltaMs,
    ghostCts: Math.min(baseline.lapEndCts, baseline.lapStartCts + elapsed) }
}
