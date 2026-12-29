import { byTime, dateOf, sessionNotes, type BestRecord } from './bestHistory'

export type SessionOrder = 'newest' | 'oldest' | 'fastest'
export function sessionId(record: Pick<BestRecord, 'sessionId' | 'source'>) { return record.sessionId ?? record.source }

export interface SessionFilter {
  layout: string
  // Omitted shows every session. An explicit null selects unknown models.
  kartModel?: string | null
  day: string
  query: string
  order: SessionOrder
  baseline: string
}

// Unknown dates always go last. A manual date provides no time of day, even
// when the underlying video still has camera metadata. IDs only stabilize ties.
function chronological(a: BestRecord, b: BestRecord, sign: number) {
  const left = dateOf(a), right = dateOf(b)
  if (!left || !right) return Number(!left) - Number(!right) || a.source.localeCompare(b.source)
  const day = sign * left.localeCompare(right)
  if (day) return day
  const x = !a.drivingDate && a.cameraUtc, y = !b.drivingDate && b.cameraUtc
  if (x && y) return sign * (Date.parse(x) - Date.parse(y)) || a.source.localeCompare(b.source)
  return Number(!x) - Number(!y) || a.source.localeCompare(b.source)
}

export function sessionList(records: BestRecord[], filter: SessionFilter) {
  const { layout, day, order, baseline } = filter
  const query = filter.query.trim().toLowerCase()
  const group = records.filter(r => r.layout === layout)
  const dates = new Set(group.map(dateOf))
  const days = [...dates].filter((d): d is string => d !== null).sort().reverse()
  if (dates.has(null)) days.push('unknown')
  const rows = group.filter(r => (filter.kartModel === undefined || (r.kartModel ?? null) === filter.kartModel) &&
    (!day || (dateOf(r) ?? 'unknown') === day) &&
    (!query || [r.projectName, sessionId(r), ...r.videos, ...sessionNotes(r)].some(s => s.toLowerCase().includes(query))))
  rows.sort(order === 'fastest' ? byTime : (a, b) => chronological(a, b, order === 'oldest' ? 1 : -1))
  const selected = rows.find(r => sessionId(r) === baseline)
  const fastest = rows.reduce<BestRecord | undefined>((a, b) => !a || byTime(b, a) < 0 ? b : a, undefined)
  return { rows, total: group.length, days, selected, base: selected ?? fastest }
}

export function meanLap(record: BestRecord): number | null {
  return record.laps ? record.laps.reduce((sum, lap) => sum + lap.timeMs, 0) / record.laps.length : null
}
