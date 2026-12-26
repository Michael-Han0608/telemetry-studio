import type { ImuSample } from '../types'
import { findBracketIndex } from './interpolate'

// Normalized GoPro samples are about 40–45 ms apart. Fail closed if roughly
// six consecutive samples are missing, independent of the widget's smoothing.
export const MAX_IMU_GAP_MS = 250

interface Segment { cts: number; start: number; end: number }

export function imuStream(input: ImuSample[], gravity = false) {
  const samples: ImuSample[] = []
  const segments: Segment[] = []
  for (const s of input) {
    if (![s.cts, s.x, s.y, s.z].every(Number.isFinite)) continue
    if (gravity && Math.hypot(s.x, s.y, s.z) < 1e-6) continue
    // Old multi-chapter caches can repeat a few ms around the splice.
    const previous = samples.at(-1)
    if (previous && s.cts <= previous.cts) continue
    if (!previous || s.cts - previous.cts > MAX_IMU_GAP_MS) {
      segments.push({ cts: s.cts, start: samples.length, end: samples.length })
    } else {
      segments[segments.length - 1].end = samples.length
    }
    samples.push(s)
  }

  function rangeAt(cts: number): Segment | null {
    if (!Number.isFinite(cts) || !segments.length || cts < segments[0].cts) return null
    const segment = segments[findBracketIndex(segments, cts)]
    return cts <= samples[segment.end].cts ? segment : null
  }

  return { samples, rangeAt, hasAt: (cts: number) => rangeAt(cts) !== null }
}
