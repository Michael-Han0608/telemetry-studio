import type { TelemetrySample, VboLog } from '../types'
import { DEFAULT_GPS_TRACK_FILTER_OPTIONS, filterGpsTrack } from './gpsTrackFilter'

export const DAY_MS = 86400000

function utc(text: string): number {
  const match = /^(\d{1,2}):?(\d{2}):?(\d{2})(\.\d+)?$/.exec(text)
  if (!match) return NaN
  const [, h, m, s, fraction] = match
  if (+h > 23 || +m > 59 || +s > 59) return NaN
  return Math.round(((+h * 60 + +m) * 60 + +s + Number(fraction ?? 0)) * 1000)
}

const fields = (line: string): string[] => line.trim().split(/[\t ]+/)
const norm = (field: string): string => field.toLowerCase().replace(/[^a-z0-9]/g, '')

// Standard VBOX coordinates are *minutes* north and WEST. Only use degrees if
// explicitly labelled. A small coordinate can equally well be near Greenwich.
export function parseVbo(text: string, fileName: string): VboLog {
  let section = ''
  let columns: string[] = []
  let rows = 0, day = 0, first = -1, last = -1
  const points: TelemetrySample[] = []
  const column = (...keys: string[]): number => columns.findIndex(k => keys.includes(k))
  let time = -1, lat = -1, lon = -1, speed = -1, alt = -1, sats = -1, course = -1, vertical = -1
  let lateral = -1, longitudinal = -1, degrees = false
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      section = norm(line.split(']')[0])
      if (section === 'data') {
        time = column('time', 'utc', 'utctime')
        lat = column('lat', 'latitude', 'latdeg', 'latitudedeg')
        lon = column('long', 'lon', 'longitude', 'londeg', 'longdeg', 'longitudedeg')
        speed = column('velocity', 'speed', 'velocitykmh', 'speedkmh', 'speedkph', 'speedms', 'velocityms')
        if ([time, lat, lon, speed].includes(-1)) throw new Error('VBO needs time, lat, long and velocity columns.')
        degrees = columns[lat].endsWith('deg')
        if (degrees !== columns[lon].endsWith('deg')) throw new Error('Inconsistent VBO coordinate units.')
        alt = column('height', 'altitude', 'alt')
        sats = column('sats', 'satellites')
        vertical = column('vertvel', 'vertvelocity', 'verticalvelocity', 'vertvelkmh')
        course = column('heading', 'course', 'headingdeg')
        lateral = column('latacc', 'lataccg', 'lateralg', 'lateralaccelerationg')
        longitudinal = column('longacc', 'longaccg', 'longitudinalg', 'longitudinalaccelerationg')
      }
      continue
    }
    if (section === 'columnnames') {
      columns.push(...fields(line).map(norm))
      continue
    }
    if (section !== 'data') continue
    rows++
    const row = fields(line)
    const clock = utc(row[time])
    if (!Number.isFinite(clock)) continue
    if (last % DAY_MS > 18 * 3600000 && clock < 6 * 3600000) day += DAY_MS
    const stamp = clock + day
    if (first < 0) first = stamp
    if (stamp <= last || stamp - first > DAY_MS) continue
    last = stamp
    const north = Number(row[lat]) / (degrees ? 1 : 60)
    const east = Number(row[lon]) / (degrees ? 1 : -60)
    const mps = Number(row[speed]) / (columns[speed].endsWith('ms') ? 1 : 3.6)
    const altitude = alt < 0 ? 0 : Number(row[alt])
    const count = Number(row[sats])
    if (![north, east, mps, altitude].every(Number.isFinite) ||
        Math.abs(north) > 90 || Math.abs(east) > 180 || (!north && !east) ||
        mps < 0 || mps > 200 || (sats >= 0 && (!Number.isInteger(count) || count < 1 || count > 255 || count % 64 === 0))) continue
    const point: TelemetrySample = {
      cts: stamp - first, lat: north, lon: east, speed2D: mps, altitude,
      speed3D: Number.isFinite(+row[vertical]) ? Math.hypot(mps, Number(row[vertical]) / 3.6) : mps
    }
    if (sats >= 0) point.satellites = count % 64
    if (+row[course] >= 0 && +row[course] <= 360) point.headingDeg = +row[course] % 360
    if (Math.abs(+row[lateral]) < 50 && Math.abs(+row[longitudinal]) < 50) {
      point.lateralG = +row[lateral]
      point.longitudinalG = +row[longitudinal]
    }
    points.push(point)
  }
  // Keep valid runs on both sides of an outage; no interpolation through GPS breaks.
  const { samples } = filterGpsTrack(points, { ...DEFAULT_GPS_TRACK_FILTER_OPTIONS, dominantShare: 1 })
  if (samples.length < 2) throw new Error('No usable track. Check the VBO header and GPS fixes.')
  return { fileName, startUtcMs: first, samples, rows }
}
