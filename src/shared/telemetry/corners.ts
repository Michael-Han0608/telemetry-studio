import type { LatLon, TrackCorner, TelemetrySample } from '../types'
import { anchorAt, locateMarker, pointOnRoute, type TrackTimingModel } from './trackTiming'
import { projectCoordinates, type ProjectedPoint } from './interpolate'

export const INVALID_CORNERS = 'Corner positions cannot be verified on this circuit. Check the line, direction and corner limits.'
export interface CornerRegion {
  name: string
  start: number
  end: number
  midpoint: LatLon
  paths: LatLon[][]
}

export function createCorner(model: TrackTimingModel, origin: LatLon, name: string, start: number, end: number): TrackCorner | null {
  const route = model.geometry
  if (!route || !model.gates || ![start, end].every(d => Number.isFinite(d) && d >= 0 && d <= route.length)) return null
  const pin = (d: number) => ({ ...pointOnRoute(route, d), anchor: anchorAt(route, d) })
  return { name: name.trim(), origin: { lat: origin.lat, lon: origin.lon }, entry: pin(start), exit: pin(end) }
}

export function insideCorner(region: CornerRegion, distance: number): boolean {
  return region.start < region.end ? distance >= region.start && distance < region.end
    : distance >= region.start || distance < region.end
}

// Project once per geometry change. Never alter timing gates, crossing identities
// or stored pins when a recording is temporarily missing a usable reference lap.
export function resolveCorners(model: TrackTimingModel | null, origin: LatLon | null,
  corners: TrackCorner[]): CornerRegion[] | null {
  const regions = verifiedCorners(model, origin, corners)
  return regions.length === corners.length ? regions : null
}

// Rendering may keep independently verified regions. Applying or saving a
// configuration still requires the entire set to pass resolveCorners.
export function verifiedCorners(model: TrackTimingModel | null, origin: LatLon | null,
  corners: TrackCorner[]): CornerRegion[] {
  if (!corners.length) return []
  const route = model?.geometry
  if (!origin || !model?.gates || !route) return []
  const length = route.length
  const regions: CornerRegion[] = []
  const occupied: [number, number, string][] = []
  const conflicts = new Set<string>()
  for (const corner of corners) {
    const moved = corner.origin.lat !== origin.lat || corner.origin.lon !== origin.lon
    const locate = (pin: TrackCorner['entry']) => locateMarker(route, pin, moved, true)?.distance
    const start = locate(corner.entry), end = locate(corner.exit)
    if (start === undefined || end === undefined) continue
    const span = (end - start + length) % length
    const original = (corner.exit.anchor.progress - corner.entry.anchor.progress + 1) % 1
    // Avoid complementary arcs if a short zone collapses or changes order.
    if (span < 5 || length - span < 5 || !original || Math.abs(span / length - original) > original / 2) continue
    const intervals: [number, number][] = start < end ? [[start, end]] : [[start, length], [0, end]]
    const paths: LatLon[][] = []
    for (const [a, b] of intervals) {
      if (b <= a) continue
      for (const [lo, hi, name] of occupied) {
        if (a < hi && b > lo) {
          conflicts.add(name)
          conflicts.add(corner.name)
        }
      }
      occupied.push([a, b, corner.name])
      const path = route.points.filter(p => p.distance > a && p.distance < b)
        .map(({ lat, lon }) => ({ lat, lon }))
      paths.push([pointOnRoute(route, a), ...path, pointOnRoute(route, b)])
    }
    regions.push({ name: corner.name, start, end, paths, midpoint: pointOnRoute(route, (start + span / 2) % length) })
  }
  return regions.filter(r => !conflicts.has(r.name)).sort((a, b) => a.start - b.start)
}

export interface CornerOverlay {
  name: string
  center: ProjectedPoint
  paths: ProjectedPoint[][]
}

export function projectCorners(samples: TelemetrySample[], regions: CornerRegion[] | null): CornerOverlay[] {
  if (!regions?.length || !samples.length) return []
  const project = projectCoordinates(samples)
  return regions.map(region => ({
    name: region.name, center: project(region.midpoint), paths: region.paths.map(path => path.map(project))
  }))
}
