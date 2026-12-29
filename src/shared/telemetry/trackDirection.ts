import type { Track } from '../project/tracks'

type Outline = NonNullable<Track['outline']>

// Only give a global rotation to a simple closed path. Travel order and finish
// bearing remain meaningful on a figure eight even when rotation is undefined.
export function circuitDirection(outline: Outline): 'clockwise' | 'counterclockwise' | 'unknown' {
  const points = outline.points
  const n = points.length
  const side = (i: number, j: number, k: number) => {
    const a = points[i], b = points[j], c = points[k]
    return (b.lon - a.lon) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lon - a.lon)
  }
  let twiceArea = 0
  for (let i = 0; i < n; i++) {
    const b = (i + 1) % n
    twiceArea += side(0, i, b)
    for (let j = i + 2; j < n; j++) {
      const d = (j + 1) % n
      if (i === d) continue
      const a1 = points[i], a2 = points[b], b1 = points[j], b2 = points[d]
      if (Math.min(a1.lon, a2.lon) > Math.max(b1.lon, b2.lon) || Math.min(b1.lon, b2.lon) > Math.max(a1.lon, a2.lon) ||
          Math.min(a1.lat, a2.lat) > Math.max(b1.lat, b2.lat) || Math.min(b1.lat, b2.lat) > Math.max(a1.lat, a2.lat)) continue
      if (side(i, b, j) * side(i, b, d) <= 0 && side(j, d, i) * side(j, d, b) <= 0) return 'unknown'
    }
  }
  return twiceArea > 0 ? 'counterclockwise' : twiceArea < 0 ? 'clockwise' : 'unknown'
}
