import type { ExternalSources, TelemetryData, TelemetrySample, VboLog } from '../types'
import { canConnectGpsSamples } from './gpsContinuity'
import { findBracketIndex } from './interpolate'
import { DAY_MS } from './vbo'

export function cameraTrack(t: TelemetryData): ExternalSources['camera'] {
  if (t.sources) return t.sources.camera
  if (t.gpsStream === 'VBO') throw new Error('Missing VBO source settings.')
  return { deviceName: t.deviceName, gpsStream: t.gpsStream, samples: t.samples }
}

export function attachLog(t: TelemetryData, log: VboLog): ExternalSources {
  const recorded = log.samples.every(p => p.lateralG !== undefined && p.longitudinalG !== undefined)
  return { camera: cameraTrack(t), log, offsetMs: 0, driftMs: 0, useLog: true,
    gSource: t.accel.length ? 'camera' : recorded ? 'recorded' : 'gps' }
}

export function scaleFor(log: VboLog, driftMs: number): number {
  return 1 + driftMs / log.samples[log.samples.length - 1].cts
}

/** Positive offset means that the log starts AFTER frame zero. Never resample an
 * already shifted track. Re-opening, nudging or appending chapters is lossless. */
export function selectSource(t: TelemetryData, sources: ExternalSources): TelemetryData {
  const { log, camera, offsetMs, driftMs, useLog } = sources
  const prev = t.sources
  const sameGps = useLog ? prev?.useLog && prev.log === log && prev.offsetMs === offsetMs && prev.driftMs === driftMs
    : t.samples === camera.samples || (!!prev && !prev.useLog && prev.camera.samples === camera.samples)
  const motion = sameGps ? t.motion : undefined
  if (!useLog) return { ...t, ...camera, sources, motion }
  const scale = scaleFor(log, driftMs)
  if (!Number.isFinite(scale) || scale <= 0 || !Number.isFinite(offsetMs)) throw new Error('Invalid clock adjustment.')
  const samples: TelemetrySample[] = []
  for (const p of log.samples) {
    const cts = Math.round((offsetMs + p.cts * scale) * 1000) / 1000
    if (cts >= 0 && cts <= t.videoDurationMs) samples.push({ ...p, cts })
  }
  if (samples.length < 2) throw new Error('No overlap. Adjust the VBO offset.')
  return { ...t, deviceName: log.fileName, gpsStream: 'VBO', samples, sources, motion }
}

export function quality(points: TelemetrySample[], duration: number) {
  const steps: number[] = []
  let longest = 0, breaks = 0, covered = 0
  for (let i = 1; i < points.length; i++) {
    const step = points[i].cts - points[i - 1].cts
    steps.push(step)
    if (canConnectGpsSamples(points[i - 1], points[i])) covered += step
    else breaks++
    longest = Math.max(longest, step)
  }
  steps.sort((a, b) => a - b)
  const hz = steps.length ? 1000 / steps[Math.floor(steps.length / 2)] : 0
  return { hz, breaks, longest, coverage: duration > 0 ? Math.min(1, covered / duration) : 0 }
}

export function clockOffset(log: VboLog, videoUtcMs: number): number {
  const diff = log.startUtcMs - videoUtcMs % DAY_MS
  return diff - DAY_MS * Math.round(diff / DAY_MS)
}

export function speedAt(points: TelemetrySample[], ms: number): number | null {
  const i = findBracketIndex(points, ms)
  if (i < 0 || ms < points[i].cts) return null
  const a = points[i], b = points[i + 1]
  if (a.cts === ms) return a.speed2D
  if (!b || !canConnectGpsSamples(a, b)) return null
  return a.speed2D + (b.speed2D - a.speed2D) * (ms - a.cts) / (b.cts - a.cts)
}

// Bounded coarse-to-fine search on speed traces. Reject constant speeds, sparse
// overlaps and multiple plausible lap offsets instead of guessing a match.
export function matchSpeeds(sources: ExternalSources): { offsetMs: number; score: number } | null {
  const { camera, log, driftMs, offsetMs } = sources
  if (camera.samples.length < 20) return null
  const scale = scaleFor(log, driftMs)
  const anchors = camera.samples.filter((_, i) => i % Math.ceil(camera.samples.length / 400) === 0)
  const score = (offset: number): number => {
    let n = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0
    for (const p of anchors) {
      const b = speedAt(log.samples, (p.cts - offset) / scale)
      if (b === null) continue
      const a = p.speed2D
      n++; x += a; y += b; xx += a * a; yy += b * b; xy += a * b
    }
    const dx = n * xx - x * x, dy = n * yy - y * y
    if (n < Math.max(15, anchors.length * 0.55) || Math.min(dx, dy) < n * n * 0.25) return -1
    return (n * xy - x * y) / Math.sqrt(dx * dy)
  }
  // A camera may not acquire its first fix until several minutes into a video.
  // Also search around the first and last shared fixes, keeping a bounded number
  // of evaluations even on long recordings. Score competing offsets together.
  const offsets = new Set<number>()
  for (let i = -240; i <= 240; i++) offsets.add(offsetMs + i * 500)
  for (const edge of [0, -1]) {
    const aligned = camera.samples.at(edge)!.cts - log.samples.at(edge)!.cts * scale
    const origin = Math.round(aligned / 500) * 500
    for (let i = -60; i <= 60; i++) offsets.add(origin + i * 500)
  }
  const candidates = Array.from(offsets, ms => ({ offsetMs: ms, score: score(ms) }))
    .sort((a, b) => b.score - a.score)
  // A near-perfect lap can be a poor coarse candidate when its true peak is
  // between grid points. Refine distinct neighborhoods on the same fine grid
  // before comparing them. Cap extra work for long or very repetitive sessions.
  const peaks: typeof candidates = []
  for (const candidate of candidates) {
    if (candidate.score < 0 || peaks.length === 12) break
    if (peaks.some(p => Math.abs(p.offsetMs - candidate.offsetMs) <= 1000)) continue
    peaks.push(candidate)
  }
  const refined = peaks.map(peak => {
    let best = peak
    for (let step = -25; step <= 25; step++) {
      const ms = peak.offsetMs + step * 20
      const r = score(ms)
      if (r > best.score) best = { offsetMs: ms, score: r }
    }
    return best
  }).sort((a, b) => b.score - a.score)
  const best = refined[0]
  if (!best || best.score < 0.75 || [...refined, ...candidates].some(c =>
    Math.abs(c.offsetMs - best.offsetMs) > 3500 && c.score >= best.score - 0.035)) return null
  return best
}
