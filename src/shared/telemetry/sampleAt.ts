import { motionWeight, validatedSegments } from './motionQuality'
import type { ImuSample, MotionMethod, MotionSegment, TelemetryData, TelemetrySample } from '../types'
import { findBracketIndex, gaussianSmoothedValueAt, positionAt, projectTrack, smoothTrackPoints, type ProjectedPoint } from './interpolate'
import { applyCalibration, calibrateAxes, GRAVITY_MPS2, type AutoAxisCalibration, type AxisCalibration } from './imuCalibration'
import { imuStream } from './imuContinuity'
import { distanceMeters } from './laps'
import { canConnectGpsSamples } from './gpsContinuity'

export interface TrackBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

export interface GForceReading {
  lateralG: number
  longitudinalG: number
}

export interface GForceHistoryPoint extends GForceReading {
  cts: number
}

export interface RollAngleReading {
  degrees: number
  /** Whether this reading came from the real gravity-vector stream (accurate, no cornering
   *  contamination) or the accelerometer-tilt fallback (reads exaggerated during hard cornering --
   *  see shared/render/drawRollAngle.ts). */
  source: 'gravity' | 'accelFallback'
}

export interface SessionStats {
  /** GPS arc-length traveled between startCts and endCts (NOT from the start of the recording --
   *  see sessionStatsAt), meters. */
  totalDistanceM: number
  /** Fastest speed2D reached between startCts and endCts, m/s. */
  maxSpeedMps: number
}

export interface ElevationProfilePoint {
  /** Cumulative GPS arc-length from the very start of the recording, meters -- the x-axis for the
   *  Elevation widget's graph (distance-based, not time-based, so the profile's shape matches the
   *  real geography regardless of how fast/slow any particular section was driven). */
  distanceM: number
  altitude: number
  cts: number
}

export type GForceSource = MotionMethod | 'gps' | 'recorded' | 'camera' | 'blend' | 'unavailable'

export interface TelemetrySampler {
  calibratedSegments: MotionSegment[]
  gForceSourceAt: (cts: number, smoothingMs?: number) => GForceSource
  gpsCoverageFraction: number
  gpsBreakCount: number
  /** Raw telemetry samples, e.g. for lap-crossing detection against a start/finish lat/lon. */
  samples: TelemetrySample[]
  /** Static, precomputed track polyline in local planar meters (equirectangular projection). */
  trackPoints: ProjectedPoint[]
  bounds: TrackBounds
  /** Raw speed2D per sample, 1:1 index-aligned with trackPoints/samples -- for the GPS Track
   *  widget's optional speed/braking-colored line. Precomputed once so per-frame drawing never
   *  re-walks the full samples array. */
  trackSpeeds: number[]
  /** cts per sample, 1:1 index-aligned with trackPoints/trackSpeeds -- needed alongside trackSpeeds
   *  to compute per-segment acceleration (braking color mode) without re-reading `samples` itself. */
  trackCts: number[]
  /** Session-relative min/max of trackSpeeds, precomputed once. */
  speedBounds: { min: number; max: number }
  /** Smoothly interpolated position (Catmull-Rom) at video time `cts` (ms). */
  positionAt: (cts: number) => ProjectedPoint
  /** Whether `cts` falls inside the retained, trustworthy GPS sample range. */
  hasPositionAt: (cts: number) => boolean
  /**
   * Speed (m/s) at video time `cts`, Gaussian-smoothed over a `smoothingMs` window to damp
   * raw GPS jitter. A window floor keeps the result continuous between samples even at
   * smoothingMs = 0.
   */
  speedAt: (cts: number, smoothingMs?: number) => number
  /** Whether the session had ACCL data to calibrate against at all -- widgets show an
   *  "unavailable" state instead of a misleading reading when this is false. */
  hasImuData: boolean
  hasAccelAt: (cts: number) => boolean
  hasGyroAt: (cts: number) => boolean
  hasGravityAt: (cts: number) => boolean
  hasGForceAt: (cts: number) => boolean
  hasRollAt: (cts: number) => boolean
  hasRollData: boolean
  /** Logged and computed G follow GPS coverage; neither implies a roll sensor. */
  gFollowsGps: boolean
  /** G-force is configured from a calibrated motion stream. */
  usesMotion: boolean
  /** Axis mapping auto-detected once for this session (see imuCalibration.ts). Callers can pass
   *  their own override (property-panel manual axis mapping) instead of using this default. */
  defaultAxisCalibration: AutoAxisCalibration
  /** Gaussian-smoothed lateral/longitudinal G-force at `cts`, projected onto the calibrated axes. */
  gForceAt: (cts: number, smoothingMs?: number, calibrationOverride?: AxisCalibration) => GForceReading
  /** Raw (unsmoothed -- a real friction-circle trail is a scatter, not a smooth line) calibrated
   *  G-force points in the last `windowMs` up to `cts`, for a fading trail. */
  gForceHistoryAt: (cts: number, windowMs: number, calibrationOverride?: AxisCalibration, smoothingMs?: number) => GForceHistoryPoint[]
  /** Roll/lean angle in degrees at `cts`, from the gravity-vector stream when present, otherwise a
   *  raw-accelerometer-tilt fallback (see RollAngleReading.source). Only the vertical/lateral axes of
   *  `calibrationOverride` matter here (longitudinal is irrelevant to roll). */
  rollAngleAt: (cts: number, smoothingMs?: number, calibrationOverride?: AxisCalibration) => RollAngleReading
  /** Total distance covered and fastest speed reached strictly BETWEEN startCts and endCts -- for
   *  the Session Summary widget, which pairs this with an elapsed time also measured over that same
   *  [startCts, endCts] window (the trim range), not from the start of the recording. Distance is a
   *  cheap prefix-sum lookup (precomputed once); max speed is a linear scan over just that range's
   *  samples, which is fine since this is only queried once per relevant recompute, not per frame. */
  sessionStatsAt: (startCts: number, endCts: number) => SessionStats
  /** Static, precomputed altitude-vs-distance profile for the whole session -- the Elevation
   *  widget's graph draws this once and just moves a "now" marker along it, same "precompute the
   *  static shape, resolve only the current position per frame" split as trackPoints/dotPosition. */
  elevationProfile: ElevationProfilePoint[]
  /** Gaussian-smoothed altitude at `cts`, meters -- for the Elevation widget's numeric readout. */
  elevationAt: (cts: number, smoothingMs?: number) => number
  /** Cumulative GPS arc-length from the very start of the recording up to `cts`, meters -- for the
   *  Distance widget's live readout. A cheap prefix-sum lookup, same cumDistanceM array sessionStatsAt
   *  already uses internally. */
  distanceAt: (cts: number) => number
  /** Compass heading in degrees (0=N, 90=E, ...) at `cts`, derived from the direction of travel
   *  between GPS fixes (course over ground) -- GoPro has no magnetometer, so this is the only
   *  heading source available, and is meaningless while stationary (see headingComponents' carry-
   *  forward behavior below). Circularly smoothed (via component-wise cos/sin averaging, not a
   *  naive linear average, which would break at the 359->0 wraparound) over a `smoothingMs` window. */
  headingAt: (cts: number, smoothingMs?: number) => number
}

const MIN_SMOOTHING_MS = 60
export const DEFAULT_SPEED_SMOOTHING_MS = 350
export const DEFAULT_GFORCE_SMOOTHING_MS = 150
export const DEFAULT_ROLL_SMOOTHING_MS = 150
export const DEFAULT_ELEVATION_SMOOTHING_MS = 500
export const DEFAULT_HEADING_SMOOTHING_MS = 400

interface HeadingComponent {
  cts: number
  cosB: number
  sinB: number
}

/** One bearing per sample (degrees expressed as unit-circle cos/sin components, not a raw degree
 *  number, so headingAt can circularly average them with the existing gaussianSmoothedValueAt
 *  helper instead of needing a bespoke wraparound-aware smoother). Bearing between sample i and i+1
 *  (or i-1 and i for the last sample), in the same local planar (x=east, y=north) frame trackPoints
 *  already uses. When two consecutive points coincide (car stationary -- a zero-length segment has
 *  no real direction), the previous bearing is carried forward instead of reporting a false North,
 *  same "don't let a degenerate case dominate the reading" reasoning as the GRAV-all-zero fix. */
function computeHeadingComponents(samples: TelemetrySample[], trackPoints: ProjectedPoint[]): HeadingComponent[] {
  const n = samples.length
  if (n === 0) return []

  const components: HeadingComponent[] = new Array(n)
  let bearingRad = 0
  for (let i = 0; i < n; i++) {
    if (trackPoints[i].breakBefore) bearingRad = 0
    let a = i
    let b = i
    if (i + 1 < n && !trackPoints[i + 1].breakBefore) b = i + 1
    else if (i > 0 && !trackPoints[i].breakBefore) a = i - 1
    const dx = trackPoints[b].x - trackPoints[a].x
    const dy = trackPoints[b].y - trackPoints[a].y
    if (dx * dx + dy * dy > 1e-6) bearingRad = Math.atan2(dx, dy)
    const heading = samples[i].headingDeg
    if (heading !== undefined) bearingRad = heading * Math.PI / 180
    components[i] = { cts: samples[i].cts, cosB: Math.cos(bearingRad), sinB: Math.sin(bearingRad) }
  }
  return components
}

export function computeBounds(points: ProjectedPoint[]): TrackBounds {
  if (points.length === 0) return { minX: 0, maxX: 0, minY: 0, maxY: 0 }
  let minX = points[0].x
  let maxX = points[0].x
  let minY = points[0].y
  let maxY = points[0].y
  for (const p of points) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  return { minX, maxX, minY, maxY }
}

/** Prefix array (1:1 index-aligned with `samples`): cumulative arc-length distance up to and
 *  including that sample index. Computed once per sampler, same cost class as trackSpeeds/trackCts
 *  -- lets sessionStatsAt turn a distance-over-a-range query into one subtraction instead of an
 *  O(n) rescan every call. (Max speed over a range isn't prefix-summable the same way a running max
 *  only works for "up to index i", not arbitrary [start, end] windows -- sessionStatsAt scans just
 *  that range directly instead.) */
function computeCumulativeDistanceM(samples: TelemetrySample[]): number[] {
  const cumDistanceM: number[] = new Array(samples.length)
  let cum = 0
  for (let i = 0; i < samples.length; i++) {
    if (i > 0 && canConnectGpsSamples(samples[i - 1], samples[i])) cum += distanceMeters(samples[i - 1], samples[i])
    cumDistanceM[i] = cum
  }
  return cumDistanceM
}

/** Filters trackPoints/trackCts/trackSpeeds (1:1 index-aligned, as createTelemetrySampler produces
 *  them) down to just the samples within [trimStartMs, trimEndMs] -- used by the GPS Track widget's
 *  `trimAware` style option to crop the drawn overview shape/bounds to just the trimmed/exported
 *  range, e.g. to exclude a bad-GPS opening stretch (parked under a roof, sitting on the grid) that
 *  was trimmed out of the video. Reuses the SAME projected (x,y) coordinates the full track already
 *  computed rather than re-projecting a subset -- keeps this exactly in the same coordinate frame as
 *  the live dot position (which is interpolated against the full, untrimmed track), just a smaller
 *  slice of it. */
export function trimTrack(
  trackPoints: ProjectedPoint[],
  trackCts: number[],
  trackSpeeds: number[],
  trimStartMs: number,
  trimEndMs: number
): { trackPoints: ProjectedPoint[]; trackCts: number[]; trackSpeeds: number[] } {
  const outPoints: ProjectedPoint[] = []
  const outCts: number[] = []
  const outSpeeds: number[] = []
  for (let i = 0; i < trackCts.length; i++) {
    if (trackCts[i] >= trimStartMs && trackCts[i] <= trimEndMs) {
      outPoints.push(trackPoints[i])
      outCts.push(trackCts[i])
      outSpeeds.push(trackSpeeds[i])
    }
  }
  return { trackPoints: outPoints, trackCts: outCts, trackSpeeds: outSpeeds }
}

function computeSpeedBounds(speeds: number[]): { min: number; max: number } {
  if (speeds.length === 0) return { min: 0, max: 0 }
  let min = speeds[0]
  let max = speeds[0]
  for (const s of speeds) {
    if (s < min) min = s
    if (s > max) max = s
  }
  return { min, max }
}

export function createTelemetrySampler(telemetry: TelemetryData): TelemetrySampler {
  const samples = telemetry.samples
  // Smoothed once here so the drawn track line and the moving dot (which interpolates between
  // these same points) always agree -- the dot never appears to drift off the line.
  const trackPoints = smoothTrackPoints(projectTrack(samples))
  const bounds = computeBounds(trackPoints)
  const trackSpeeds = samples.map((s) => s.speed2D)
  const trackCts = samples.map((s) => s.cts)
  const speedBounds = computeSpeedBounds(trackSpeeds)
  const cumDistanceM = computeCumulativeDistanceM(samples)
  let coveredMs = 0
  let gpsBreakCount = 0
  for (let i = 1; i < samples.length; i++) {
    if (canConnectGpsSamples(samples[i - 1], samples[i])) coveredMs += samples[i].cts - samples[i - 1].cts
    else gpsBreakCount++
  }
  const elevationProfile: ElevationProfilePoint[] = samples.map((s, i) => ({ distanceM: cumDistanceM[i], altitude: s.altitude, cts: s.cts }))
  const headingComponents = computeHeadingComponents(samples, trackPoints)
  // Reuse one range object per segment. GPS-derived smoothing must not pull in readings from
  // the other side of a jump, even when the user chooses a wide smoothing window.
  const smoothingRanges: { start: number; end: number }[] = new Array(samples.length)
  let segmentStart = 0
  for (let i = 1; i <= samples.length; i++) {
    if (i === samples.length || trackPoints[i].breakBefore) {
      smoothingRanges.fill({ start: segmentStart, end: i - 1 }, segmentStart, i)
      segmentStart = i
    }
  }

  function smoothGpsValueAt<T extends { cts: number }>(values: T[], cts: number, smoothingMs: number, selectValue: (s: T) => number): number {
    return gaussianSmoothedValueAt(values, cts, Math.max(MIN_SMOOTHING_MS, smoothingMs), selectValue,
      smoothingRanges[findBracketIndex(samples, cts)])
  }

  function hasPositionAt(cts: number): boolean {
    if (!Number.isFinite(cts) || samples.length === 0 || cts < samples[0].cts || cts > samples[samples.length - 1].cts) return false
    const i = findBracketIndex(samples, cts)
    return cts === samples[i].cts || (i + 1 < samples.length && canConnectGpsSamples(samples[i], samples[i + 1]))
  }

  function elevationAt(cts: number, smoothingMs = DEFAULT_ELEVATION_SMOOTHING_MS): number {
    if (!hasPositionAt(cts)) return 0
    return smoothGpsValueAt(samples, cts, smoothingMs, (s) => s.altitude)
  }

  function distanceAt(cts: number): number {
    if (samples.length === 0) return 0
    return cumDistanceM[findBracketIndex(samples, cts)]
  }

  function headingAt(cts: number, smoothingMs = DEFAULT_HEADING_SMOOTHING_MS): number {
    if (!hasPositionAt(cts) || headingComponents.length === 0) return 0
    const cosAvg = smoothGpsValueAt(headingComponents, cts, smoothingMs, (c) => c.cosB)
    const sinAvg = smoothGpsValueAt(headingComponents, cts, smoothingMs, (c) => c.sinB)
    const deg = (Math.atan2(sinAvg, cosAvg) * 180) / Math.PI
    return deg < 0 ? deg + 360 : deg
  }

  function sessionStatsAt(startCts: number, endCts: number): SessionStats {
    if (samples.length === 0) return { totalDistanceM: 0, maxSpeedMps: 0 }
    const startIdx = findBracketIndex(samples, startCts)
    const endIdx = findBracketIndex(samples, endCts)
    const totalDistanceM = Math.max(0, cumDistanceM[endIdx] - cumDistanceM[startIdx])
    let maxSpeedMps = 0
    for (let i = startIdx; i <= endIdx; i++) maxSpeedMps = Math.max(maxSpeedMps, trackSpeeds[i])
    return { totalDistanceM, maxSpeedMps }
  }

  const acceleration = imuStream(telemetry.accel)
  const rotation = imuStream(telemetry.gyro)
  const gravity = imuStream(telemetry.gravity, true)
  const accel = acceleration.samples
  const defaultAxisCalibration = calibrateAxes(acceleration, gravity.samples, samples)

  const motion = telemetry.motion
  const automatic = motion?.mode === 'auto'
  const explicitMotion = !!motion && motion.mode !== 'gps' && motion.mode !== 'auto'
  const gSource = motion?.mode === 'gps' || motion?.mode === 'auto' ? 'gps' :
    explicitMotion ? 'camera' : (telemetry.sources?.gSource ?? 'camera')
  const gpsG = gSource === 'camera' ? null : samples.map((s, i): GForceHistoryPoint => {
    if (gSource === 'recorded') return {
      cts: s.cts,
      lateralG: (s.lateralG ?? 0) * (telemetry.sources?.invertLateralG ? -1 : 1),
      longitudinalG: (s.longitudinalG ?? 0) * (telemetry.sources?.invertLongitudinalG ? -1 : 1)
    }
    // Estimate dv/dt and v*d(course)/dt on a short baseline within this GPS segment.
    // atan2 of cross and dot takes the short arc even when heading wraps at North.
    const range = smoothingRanges[i]
    const a = Math.max(range.start, findBracketIndex(samples, s.cts - 180))
    const b = Math.min(range.end, Math.max(i + 1, findBracketIndex(samples, s.cts + 180)))
    const dt = (samples[b].cts - samples[a].cts) / 1000
    if (dt <= 0) return { cts: s.cts, lateralG: 0, longitudinalG: 0 }
    const from = headingComponents[a], to = headingComponents[b]
    const angle = Math.atan2(from.cosB * to.sinB - from.sinB * to.cosB, from.cosB * to.cosB + from.sinB * to.sinB)
    return {
      cts: s.cts, lateralG: s.speed2D < 1 ? 0 : s.speed2D * angle / dt / GRAVITY_MPS2,
      longitudinalG: (samples[b].speed2D - samples[a].speed2D) / dt / GRAVITY_MPS2
    }
  })

  function gpsReading(cts: number, smoothing: number): GForceReading {
    return {
      longitudinalG: smoothGpsValueAt(gpsG!, cts, smoothing, p => p.longitudinalG),
      lateralG: smoothGpsValueAt(gpsG!, cts, smoothing, p => p.lateralG)
    }
  }

  // Old auto projects stored the entire fit window. Check these against the
  // active GPS reference in memory without changing the saved explicit modes.
  const calibratedSegments = (motion?.segments ?? []).flatMap(s => {
    if (!automatic || s.outputLongitudinalCorrelation !== undefined) return [s]
    if (!s.points.every(p => hasPositionAt(p.cts))) return []
    return validatedSegments(s, s.points.map(p => gpsReading(p.cts, DEFAULT_GFORCE_SMOOTHING_MS)))
  })
  const motionIndex = calibratedSegments.map(s => ({ cts: s.startMs, ...s }))
  const motionAt = (cts: number) => {
    if (!Number.isFinite(cts)) return undefined
    const s = motionIndex[findBracketIndex(motionIndex, cts)]
    return s && cts >= s.startMs && cts <= s.endMs ? s : undefined
  }

  function motionReading(segment: MotionSegment, cts: number, smoothingMs: number): GForceReading {
    const window = Math.max(100, smoothingMs)
    return {
      lateralG: gaussianSmoothedValueAt(segment.points, cts, window, p => p.lateralG),
      longitudinalG: gaussianSmoothedValueAt(segment.points, cts, window, p => p.longitudinalG)
    }
  }

  // A short disagreement can occur between two 10 Hz samples. Evaluate the
  // smoothed signals every 20 ms, then limit mix changes in both directions
  // to a 500 ms transition. Cache per segment and smoothing setting, so
  // arbitrary seeking and out-of-order export frames give identical results.
  const mixCache = new WeakMap<MotionSegment, Map<number, Float64Array>>()
  function mixAt(segment: MotionSegment, cts: number, smoothing: number): number {
    const step = 20, ramp = step / 500
    const cache = mixCache.get(segment) ?? new Map<number, Float64Array>()
    let weights = cache.get(smoothing)
    if (!weights) {
      weights = new Float64Array(Math.ceil((segment.endMs - segment.startMs) / step) + 1)
      for (let i = 1; i < weights.length-1; i++) {
        const ms = segment.startMs + i * step
        if (!hasPositionAt(ms)) continue
        const cap = motionWeight(motionReading(segment, ms, smoothing), gpsReading(ms, smoothing))
        weights[i] = Math.min(cap, weights[i-1] + ramp, (segment.endMs - ms) / 500)
      }
      for (let i = weights.length-2; i > 0; i--) weights[i] = Math.min(weights[i], weights[i+1] + ramp)
      if (cache.size >= 4) cache.clear()
      cache.set(smoothing, weights)
      mixCache.set(segment, cache)
    }
    const index = (cts - segment.startMs) / step, i = Math.floor(index)
    return i >= weights.length - 1 ? 0 : weights[i] + (index-i) * (weights[i+1] - weights[i])
  }

  function automaticReading(cts: number, smoothingMs: number): { source: GForceSource; reading: GForceReading } {
    if (!hasPositionAt(cts)) return { source: 'unavailable', reading: { lateralG: 0, longitudinalG: 0 } }
    const gps = gpsReading(cts, smoothingMs)
    const segment = motionAt(cts)
    if (!segment) return { source: 'gps', reading: gps }
    const imu = motionReading(segment, cts, smoothingMs)
    const w = Math.min(motionWeight(imu, gps), mixAt(segment, cts, smoothingMs))
    if (w <= 0) return { source: 'gps', reading: gps }
    if (w >= 1) return { source: segment.method, reading: imu }
    return { source: 'blend', reading: {
      lateralG: gps.lateralG + w * (imu.lateralG - gps.lateralG),
      longitudinalG: gps.longitudinalG + w * (imu.longitudinalG - gps.longitudinalG)
    } }
  }

  function gForceSourceAt(cts: number, smoothingMs = DEFAULT_GFORCE_SMOOTHING_MS): GForceSource {
    if (automatic) return automaticReading(cts, smoothingMs).source
    if (explicitMotion) return motionAt(cts)?.method ?? 'unavailable'
    return (gpsG ? hasPositionAt(cts) : acceleration.hasAt(cts)) ? gSource : 'unavailable'
  }

  function gForceAt(cts: number, smoothingMs = DEFAULT_GFORCE_SMOOTHING_MS, calibrationOverride?: AxisCalibration): GForceReading {
    if (automatic) return automaticReading(cts, smoothingMs).reading
    const segment = motionAt(cts)
    if (segment) return motionReading(segment, cts, smoothingMs)
    if (explicitMotion) return { lateralG: 0, longitudinalG: 0 }
    if (gpsG) return hasPositionAt(cts) ? gpsReading(cts, smoothingMs) : { lateralG: 0, longitudinalG: 0 }
    const range = acceleration.rangeAt(cts)
    if (!range) return { lateralG: 0, longitudinalG: 0 }
    const cal = calibrationOverride ?? defaultAxisCalibration
    const window = Math.max(MIN_SMOOTHING_MS, smoothingMs)
    const longitudinalMps2 = gaussianSmoothedValueAt(accel, cts, window, (s: ImuSample) => applyCalibration(s, cal).longitudinal, range)
    const lateralMps2 = gaussianSmoothedValueAt(accel, cts, window, (s: ImuSample) => applyCalibration(s, cal).lateral, range)
    return { longitudinalG: longitudinalMps2 / GRAVITY_MPS2, lateralG: lateralMps2 / GRAVITY_MPS2 }
  }

  // Automatic history uses one time base across all source transitions.
  // GPS discontinuities still bound the visible trail and smoothing windows.
  const autoTrail = new Map<number, GForceHistoryPoint>()
  let trailSmoothing = DEFAULT_GFORCE_SMOOTHING_MS
  function gForceHistoryAt(cts: number, windowMs: number, calibrationOverride?: AxisCalibration, smoothingMs = DEFAULT_GFORCE_SMOOTHING_MS): GForceHistoryPoint[] {
    if (gpsG) {
      if (!hasPositionAt(cts)) return []
      const end = findBracketIndex(gpsG, cts)
      const start = Math.max(smoothingRanges[end].start, findBracketIndex(gpsG, cts-windowMs))
      const trail = gpsG.slice(start, end+1).filter(p => p.cts >= cts-windowMs)
      if (!automatic) return trail
      if (smoothingMs !== trailSmoothing) {
        autoTrail.clear()
        trailSmoothing = smoothingMs
      }
      return trail.map(p => {
        let value = autoTrail.get(p.cts)
        if (!value) {
          value = { cts: p.cts, ...gForceAt(p.cts, smoothingMs) }
          autoTrail.set(p.cts, value)
        }
        return value
      })
    }
    const segment = motionAt(cts)
    if (segment) {
      const start = findBracketIndex(segment.points, cts-windowMs)
      const end = findBracketIndex(segment.points, cts)
      return segment.points.slice(start, end+1).filter(p => p.cts >= cts-windowMs)
    }
    if (explicitMotion) return []
    const range = acceleration.rangeAt(cts)
    if (!range) return []
    const cal = calibrationOverride ?? defaultAxisCalibration
    const startCts = cts - windowMs
    const startIdx = Math.max(range.start, findBracketIndex(accel, startCts))
    const endIdx = findBracketIndex(accel, cts)
    const points: GForceHistoryPoint[] = []
    for (let i = startIdx; i <= endIdx; i++) {
      if (accel[i].cts < startCts || accel[i].cts > cts) continue
      const projected = applyCalibration(accel[i], cal)
      points.push({ cts: accel[i].cts, longitudinalG: projected.longitudinal / GRAVITY_MPS2, lateralG: projected.lateral / GRAVITY_MPS2 })
    }
    return points
  }

  function rollAngleAt(cts: number, smoothingMs = DEFAULT_ROLL_SMOOTHING_MS, calibrationOverride?: AxisCalibration): RollAngleReading {
    const cal = calibrationOverride ?? defaultAxisCalibration
    const window = Math.max(MIN_SMOOTHING_MS, smoothingMs)
    const gravRange = gravity.rangeAt(cts)
    const range = gravRange ?? acceleration.rangeAt(cts)
    if (!range) return { degrees: 0, source: 'accelFallback' }
    const source = gravRange ? gravity.samples : accel

    const lateral = gaussianSmoothedValueAt(source, cts, window, (s: ImuSample) => applyCalibration(s, cal).lateral, range)
    const vertical = gaussianSmoothedValueAt(source, cts, window, (s: ImuSample) => applyCalibration(s, cal).vertical, range)
    const degrees = (Math.atan2(lateral, vertical) * 180) / Math.PI
    return { degrees, source: gravRange ? 'gravity' : 'accelFallback' }
  }

  return {
    gpsCoverageFraction: telemetry.videoDurationMs > 0 ? Math.min(1, coveredMs / telemetry.videoDurationMs) : 0,
    gpsBreakCount,
    samples,
    trackPoints,
    bounds,
    trackSpeeds,
    trackCts,
    speedBounds,
    positionAt: (cts: number) => positionAt(samples, trackPoints, cts),
    hasPositionAt,
    speedAt: (cts: number, smoothingMs = DEFAULT_SPEED_SMOOTHING_MS) =>
      hasPositionAt(cts) ? smoothGpsValueAt(samples, cts, smoothingMs, (s) => s.speed2D) : 0,
    hasImuData: accel.length > 0,
    hasAccelAt: acceleration.hasAt,
    hasGyroAt: rotation.hasAt,
    hasGravityAt: gravity.hasAt,
    calibratedSegments,
    gForceSourceAt,
    hasGForceAt: cts => explicitMotion ? !!motionAt(cts) : gpsG ? hasPositionAt(cts) : acceleration.hasAt(cts),
    hasRollAt: cts => gravity.hasAt(cts) || acceleration.hasAt(cts),
    hasRollData: gravity.samples.length > 0 || accel.length > 0,
    gFollowsGps: gpsG !== null,
    usesMotion: explicitMotion,
    defaultAxisCalibration,
    gForceAt,
    gForceHistoryAt,
    rollAngleAt,
    sessionStatsAt,
    elevationProfile,
    elevationAt,
    distanceAt,
    headingAt
  }
}
