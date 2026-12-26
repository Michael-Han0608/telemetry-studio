import type { ImuSample, TelemetrySample } from '../types'
import { imuStream } from './imuContinuity'
import { canConnectGpsSamples, isGpsRangeContinuous } from './gpsContinuity'
import { findBracketIndex } from './interpolate'

export interface AxisCalibration {
  verticalAxis: 0 | 1 | 2
  verticalSign: 1 | -1
  longitudinalAxis: 0 | 1 | 2
  longitudinalSign: 1 | -1
  lateralAxis: 0 | 1 | 2
  lateralSign: 1 | -1
}

export interface AutoAxisCalibration extends AxisCalibration {
  lateralReliable: boolean
  longitudinalReliable: boolean
}

export const GRAVITY_MPS2 = 9.80665

function axisValue(sample: ImuSample, axis: 0 | 1 | 2): number {
  return axis === 0 ? sample.x : axis === 1 ? sample.y : sample.z
}

function meanXYZ(samples: ImuSample[]): [number, number, number] {
  let sx = 0
  let sy = 0
  let sz = 0
  for (const s of samples) {
    sx += s.x
    sy += s.y
    sz += s.z
  }
  return [sx / samples.length, sy / samples.length, sz / samples.length]
}

/**
 * Vertical axis is the one where gravity dominates. GRAV (when present) is already a unit vector,
 * so whichever component has the largest magnitude is vertical. Without GRAV, falls back to whichever
 * raw ACCL axis's own session-average magnitude is closest to 9.80665 m/s^2 -- more robust than
 * "largest magnitude" alone, since a non-vertical axis can have a large but clearly-not-gravity mean
 * on a track with a long straight or a lot of hard acceleration in one direction.
 */
function detectVerticalAxis(accel: ImuSample[], gravity: ImuSample[]): { axis: 0 | 1 | 2; sign: 1 | -1 } {
  if (gravity.length > 0) {
    const means = meanXYZ(gravity)
    let axis: 0 | 1 | 2 = 0
    for (let i = 1; i < 3; i++) if (Math.abs(means[i]) > Math.abs(means[axis])) axis = i as 0 | 1 | 2
    return { axis, sign: means[axis] >= 0 ? 1 : -1 }
  }
  if (accel.length > 0) {
    const means = meanXYZ(accel)
    let axis: 0 | 1 | 2 = 0
    let bestDiff = Math.abs(Math.abs(means[0]) - GRAVITY_MPS2)
    for (let i = 1; i < 3; i++) {
      const diff = Math.abs(Math.abs(means[i]) - GRAVITY_MPS2)
      if (diff < bestDiff) {
        bestDiff = diff
        axis = i as 0 | 1 | 2
      }
    }
    return { axis, sign: means[axis] >= 0 ? 1 : -1 }
  }
  return { axis: 0, sign: 1 }
}

type Axis = 0 | 1 | 2
const MIN_MOVING_MPS = 3
const GPS_HALF_WINDOW_MS = 350
const IMU_HALF_WINDOW_MS = 160
const MIN_CONFIDENT_SAMPLES = 20

type ImuStream = ReturnType<typeof imuStream>

interface Motion {
  start: number
  end: number
  longitudinal: number
  lateral: number | null
  imu: [number, number]
}

// GPS bearings between individual fixes are noisy. Use chords on both sides of the
// same moving fix and a short ACCL average centred on it (no extrapolation at gaps).
function sampleMotion(continuous: ImuStream, gps: TelemetrySample[], axes: Axis[]): Motion[] {
  const accel = continuous.samples
  if (!accel.length || gps.length < 3) return []
  const motion: Motion[] = []
  // Short clips may not even span one pair of 350 ms chords. Retain a tentative
  // speed-only mapping for those, without inferring a turn from a few fixes.
  if (gps[gps.length - 1].cts - gps[0].cts < 2 * GPS_HALF_WINDOW_MS) {
    for (let i = 1; i < gps.length; i++) {
      const a = gps[i - 1], b = gps[i]
      if (Math.min(a.speed2D, b.speed2D) < MIN_MOVING_MPS || !canConnectGpsSamples(a, b)) continue
      const s = accel[findBracketIndex(accel, b.cts)]
      if (s.cts < a.cts || s.cts > b.cts) continue
      motion.push({ start: a.cts, end: b.cts, longitudinal: 1000 * (b.speed2D - a.speed2D) / (b.cts - a.cts), lateral: null,
        imu: [axisValue(s, axes[0]), axisValue(s, axes[1])] })
    }
    return motion
  }
  let nextTime = -Infinity
  for (let i = 1; i < gps.length - 1; i++) {
    const p = gps[i]
    if (p.cts < nextTime || p.speed2D < MIN_MOVING_MPS) continue
    nextTime = p.cts + 100
    const a = gps[Math.min(i - 1, findBracketIndex(gps, p.cts - GPS_HALF_WINDOW_MS))]
    const b = gps[Math.max(i + 1, findBracketIndex(gps, p.cts + GPS_HALF_WINDOW_MS))]
    const dt = (b.cts - a.cts) / 1000
    if (Math.min(a.speed2D, b.speed2D) < MIN_MOVING_MPS || dt < 0.3 || dt > 2 || !isGpsRangeContinuous(gps, a.cts, b.cts)) continue
    const longitudinal = (b.speed2D - a.speed2D) / dt
    if (Math.abs(longitudinal) > 30) continue

    const scale = Math.cos(p.lat * Math.PI / 180)
    const ax = (p.lon - a.lon) * scale, ay = p.lat - a.lat
    const bx = (b.lon - p.lon) * scale, by = b.lat - p.lat
    // Clockwise is positive: a right turn plots toward RIGHT on the G diagram.
    // atan2(cross, dot) handles north wrap. The chord midpoints are dt/2 apart.
    const angle = Math.atan2(ay * bx - ax * by, ax * bx + ay * by)
    const lateral = 2 * p.speed2D * angle / dt
    const hasHeading = Math.min(Math.hypot(ax, ay), Math.hypot(bx, by)) * 111195 >= 1

    let first = 0, second = 0, count = 0
    const start = p.cts - IMU_HALF_WINDOW_MS, end = p.cts + IMU_HALF_WINDOW_MS
    const range = continuous.rangeAt(p.cts)
    if (!range) continue
    for (let j = Math.max(range.start, findBracketIndex(accel, start)); j <= range.end && accel[j].cts <= end; j++) {
      const s = accel[j]
      if (s.cts < start) continue
      first += axisValue(s, axes[0])
      second += axisValue(s, axes[1])
      count++
    }
    if (count) motion.push({ start: a.cts, end: b.cts, longitudinal, lateral: hasHeading && Math.abs(lateral) <= 30 ? lateral : null,
      imu: [first / count, second / count] })
  }
  return motion
}

// Pearson correlation. Noise on an essentially constant channel is not evidence
// of an axis or its sign, even if the two small fluctuations happen to match.
function correlation(rows: Motion[], reference: 'longitudinal' | 'lateral', axis: number): number {
  const n = rows.length
  if (n < 4) return 0
  let x = 0, y = 0, xx = 0, yy = 0, xy = 0
  for (const row of rows) {
    const a = row[reference]!, b = row.imu[axis]
    x += a
    y += b
    xx += a * a
    yy += b * b
    xy += a * b
  }
  const varX = xx / n - (x / n) ** 2
  const varY = yy / n - (y / n) ** 2
  if (varX < 0.25 ** 2 || varY < 0.1 ** 2) return 0
  return (xy / n - (x / n) * (y / n)) / Math.sqrt(varX * varY)
}

// Dense windows give smooth estimates but overlapping chords are not independent
// observations. Verify each sign on disjoint windows and count actual motion.
function evidence(rows: Motion[], reference: 'longitudinal' | 'lateral') {
  let last = -Infinity
  const separate = rows.filter(row => {
    if (row.start < last) return false
    last = row.end
    return true
  })
  const enough = separate.length >= MIN_CONFIDENT_SAMPLES
    && separate.filter(row => Math.abs(row[reference]!) >= 1).length >= 4
  const scores = [0, 1].map(axis => {
    const dense = correlation(rows, reference, axis)
    if (Math.abs(dense) < (enough ? 0.35 : 0.6)) return 0
    // Very short, strong signals can suggest a mapping but never earn confidence.
    if (separate.length < 4) return dense
    const check = correlation(separate, reference, axis)
    if (check * dense <= 0 || Math.abs(check) < 0.35) return 0
    return Math.sign(dense) * Math.min(Math.abs(check), Math.abs(dense))
  })
  return { scores, enough }
}

/** Score both possible horizontal mappings once per session. Prefer straight-line
 * braking for dv/dt: cornering forces often dwarf longitudinal acceleration.
 * Either GPS reference can establish the axis order by itself, but only its own
 * correlation can establish a sign. Keep the deterministic fallback on no evidence. */
export function calibrateAxes(input: ImuSample[] | ImuStream, gravity: ImuSample[], gpsSamples: TelemetrySample[]): AutoAxisCalibration {
  const accel = Array.isArray(input) ? imuStream(input) : input
  const vertical = detectVerticalAxis(accel.samples, gravity)
  const axes = ([0, 1, 2] as const).filter(a => a !== vertical.axis)
  const motion = sampleMotion(accel, gpsSamples, axes)
  const withHeading = motion.filter(row => row.lateral !== null)
  const straights = withHeading.filter(row => Math.abs(row.lateral!) < 2)
  const turns = evidence(withHeading, 'lateral')
  // Coasting on a straight provides little information about the forward axis.
  // Prefer pronounced acceleration/braking only when enough windows support it.
  let speed = evidence(straights.filter(row => Math.abs(row.longitudinal) >= 1.5), 'longitudinal')
  if (!speed.enough || !speed.scores.some(Boolean)) speed = evidence(straights, 'longitudinal')
  if (!speed.enough || !speed.scores.some(Boolean)) speed = evidence(motion, 'longitudinal')

  const lateral = turns.scores, longitudinal = speed.scores
  const difference = (longitudinal[0] ** 2 + lateral[1] ** 2) - (longitudinal[1] ** 2 + lateral[0] ** 2)
  // Do not flip the axis order on a near-tie.
  const forward = difference < -0.1 ? 1 : 0
  const right = 1 - forward
  const confident = Math.abs(difference) >= 0.1
  return {
    verticalAxis: vertical.axis,
    verticalSign: vertical.sign,
    longitudinalAxis: axes[forward],
    longitudinalSign: confident && longitudinal[forward] < 0 ? -1 : 1,
    lateralAxis: axes[right],
    lateralSign: confident && lateral[right] < 0 ? -1 : 1,
    lateralReliable: confident && turns.enough && Math.abs(lateral[right]) >= 0.45,
    longitudinalReliable: confident && speed.enough && Math.abs(longitudinal[forward]) >= 0.45
  }
}

/** Builds an AxisCalibration from the property panel's manual-override fields (used when a widget's
 *  `useManualAxes` style flag is on, bypassing calibrateAxes' auto-detection for that widget instance). */
export function buildManualCalibration(
  verticalAxis: 0 | 1 | 2,
  longitudinalAxis: 0 | 1 | 2,
  verticalInverted: boolean,
  longitudinalInverted: boolean,
  lateralInverted: boolean
): AxisCalibration {
  const lateralAxis = ([0, 1, 2] as const).find((a) => a !== verticalAxis && a !== longitudinalAxis) ?? verticalAxis
  return {
    verticalAxis,
    verticalSign: verticalInverted ? -1 : 1,
    longitudinalAxis,
    longitudinalSign: longitudinalInverted ? -1 : 1,
    lateralAxis,
    lateralSign: lateralInverted ? -1 : 1
  }
}

/** Same as buildManualCalibration but for widgets (Roll/Lean Angle) that only care about
 *  vertical/lateral -- picks vertical+lateral directly instead of deriving lateral from
 *  vertical+longitudinal, since longitudinal is irrelevant to a roll reading. The unused
 *  longitudinal axis/sign are filled in arbitrarily (whichever axis is left, sign +1). */
export function buildManualCalibrationForRoll(verticalAxis: 0 | 1 | 2, lateralAxis: 0 | 1 | 2, verticalInverted: boolean, lateralInverted: boolean): AxisCalibration {
  const longitudinalAxis = ([0, 1, 2] as const).find((a) => a !== verticalAxis && a !== lateralAxis) ?? lateralAxis
  return {
    verticalAxis,
    verticalSign: verticalInverted ? -1 : 1,
    longitudinalAxis,
    longitudinalSign: 1,
    lateralAxis,
    lateralSign: lateralInverted ? -1 : 1
  }
}

/** Projects a raw IMU sample onto the calibrated axes, returning {vertical, longitudinal, lateral} in the sample's own units. */
export function applyCalibration(sample: ImuSample, calibration: AxisCalibration): { vertical: number; longitudinal: number; lateral: number } {
  return {
    vertical: axisValue(sample, calibration.verticalAxis) * calibration.verticalSign,
    longitudinal: axisValue(sample, calibration.longitudinalAxis) * calibration.longitudinalSign,
    lateral: axisValue(sample, calibration.lateralAxis) * calibration.lateralSign
  }
}
