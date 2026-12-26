import type { MotionSegment } from '../types'

type Reading = { lateralG: number; longitudinalG: number }

// Both inputs are in G, sampled at the same 10 Hz timestamps. A nearly flat
// axis has no useful correlation, but still contributes to absolute error.
function agreement(points: Reading[], gps: Reading[], start: number, end: number) {
  const n = end - start
  let squared = 0
  const axis = (key: keyof Reading) => {
    let x = 0, y = 0, xx = 0, yy = 0, xy = 0
    for (let i = start; i < end; i++) {
      const a = points[i][key], b = gps[i][key]
      x += a; y += b; xx += a*a; yy += b*b; xy += a*b
      squared += (a-b)**2
    }
    const dx = xx/n - (x/n)**2, dy = yy/n - (y/n)**2
    if (Math.min(dx, dy) < 0.05**2) return null
    return Math.max(-1, Math.min(1, (xy/n - x*y/(n*n)) / Math.sqrt(dx*dy)))
  }
  const lateral = axis('lateralG'), longitudinal = axis('longitudinalG')
  return { lateral, longitudinal, rms: Math.sqrt(squared/n) }
}

// Conservative screening, not an accuracy estimate. Test a moving five-second
// neighborhood even at the edges of the fit, then recheck each retained run.
export function validatedSegments(segment: MotionSegment, gps: Reading[]): MotionSegment[] {
  const points = segment.points
  const result: MotionSegment[] = []
  const reliable = (a: ReturnType<typeof agreement>) =>
    a.rms <= 0.45 && (a.lateral ?? 1) >= 0.25 && (a.longitudinal ?? 1) >= 0.25
  const width = Math.min(points.length, 51)
  let start = 0
  for (let i = 0; i <= points.length; i++) {
    const left = Math.max(0, Math.min(i - 25, points.length - width))
    if (i < points.length && reliable(agreement(points, gps, left, left + width))) continue
    if (i - start >= 21) {
      const a = agreement(points, gps, start, i)
      if (reliable(a)) result.push({ ...segment, startMs: points[start].cts, endMs: points[i-1].cts,
        outputLateralCorrelation: a.lateral, outputLongitudinalCorrelation: a.longitudinal,
        points: points.slice(start, i) })
    }
    start = i + 1
  }
  return result
}

// Limit IMU influence continuously as the estimates diverge. Opposite signs
// near zero are normal noise. A clear reversal on either axis vetoes the IMU.
export function motionWeight(imu: Reading, gps: Reading): number {
  const opposition = (a: number, b: number) => a*b < 0 ? Math.min(Math.abs(a), Math.abs(b)) : 0
  const conflict = Math.max(opposition(imu.lateralG, gps.lateralG), opposition(imu.longitudinalG, gps.longitudinalG))
  const delta = Math.hypot(imu.lateralG - gps.lateralG, imu.longitudinalG - gps.longitudinalG)
  return Math.max(0, Math.min(1, (0.12 - conflict)/0.08, (0.45 - delta)/0.25))
}

export function calibratedCoverage(segments: MotionSegment[], start: number, end: number): number {
  if (end <= start) return 0
  return segments.reduce((sum, s) => sum + Math.max(0, Math.min(end, s.endMs) - Math.max(start, s.startMs)), 0) / (end - start)
}
