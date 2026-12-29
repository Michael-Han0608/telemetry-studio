import { z } from 'zod'
import { profileSchema } from './tracks'

const key = z.string().regex(/^[a-f0-9]{64}$/)
const positive = z.number().positive()
// A model is a user-supplied session label. Keep case and punctuation significant.
// Older rows have no model. Labels never form part of a recording or timing key.
export const kartModelSchema = z.string().transform(value => value.normalize('NFC').trim().replace(/ +/g, ' '))
  .pipe(z.string().min(1).max(64).refine(value => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
    !/^(unknown|不知道型号)$/i.test(value)))
export const NOTE_LIMIT = 2000
export const sessionNoteSchema = z.string().transform(value => value.replace(/\r\n?/g, '\n').trim())
  .pipe(z.string().min(1).max(NOTE_LIMIT).refine(value => !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\n\t]/g, ''))))
const lapSchema = z.object({
  lapNumber: z.int().positive(), startMs: z.number().nonnegative(), timeMs: positive,
  sectorsMs: z.tuple([positive, positive, positive]), gatesM: z.tuple([positive, positive]),
  manual: z.tuple([z.boolean(), z.boolean()]), correctionsMs: z.tuple([z.number(), z.number()]),
  ignored: z.int().nonnegative(), excluded: z.int().nonnegative()
}).refine(lap => lap.gatesM[0] < lap.gatesM[1] &&
  Math.abs(lap.sectorsMs.reduce((a, b) => a + b) - lap.timeMs) < 0.001)

// One summary per recording. Never embed a project, a trajectory or an absolute path.
export const bestRecordSchema = z.strictObject({
  source: key, project: key, layout: key, trackName: z.string().min(1), lengthM: positive,
  // Older rows have only the exact source hash. New rows can also be looked up
  // when a project gains (or lacks) a camera timestamp for an individual clip.
  recording: z.strictObject({
    family: key, times: z.array(z.number().nullable()).nonempty(),
    chapters: z.array(z.strictObject({ pathKey: key, durationMs: positive, sample: key.nullable() })).optional(),
    group: key.optional(),
    // Pre-group GoPro summaries can only be checked against a directory while its project is open.
    otherDirectoryPaths: z.array(key).optional()
  }).optional(),
  profile: profileSchema.optional(), direction: z.enum(['clockwise', 'counterclockwise', 'unknown']).optional(),
  headingDeg: z.number().min(0).max(360), radiusM: positive, interpolate: z.boolean(),
  projectName: z.string().min(1), videos: z.array(z.string().min(1)).nonempty(),
  gps: z.enum(['GPS5', 'GPS9', 'VBO']), log: z.string().nullable(),
  cameraUtc: z.iso.datetime().nullable(), drivingDate: z.iso.date().nullable(), lap: lapSchema, gpsKey: key.optional(),
  // Keep the visible session ID when better evidence changes the exact source hash.
  sessionId: key.optional(),
  // Omitted by older writers. A saved best alone says nothing about the number of eligible laps.
  laps: z.array(z.strictObject({ lapNumber: z.int().positive(), startMs: z.number().nonnegative(), timeMs: positive })).nonempty().optional(),
  kartModel: kartModelSchema.optional(),
  // Preserve conflicting labels from verified chapters until the user chooses one.
  kartCandidates: z.array(kartModelSchema).min(2).optional(),
  note: sessionNoteSchema.optional(),
  // Keep distinct chapter texts intact, even when their sum exceeds one note.
  noteCandidates: z.array(sessionNoteSchema).min(2).optional()
}).refine(({ recording, videos, laps, lap, note, noteCandidates }) => {
  if (note && noteCandidates) return false
  if (recording && (recording.times.length !== videos.length ||
      (recording.chapters && recording.chapters.length !== videos.length))) return false
  if (!laps) return true
  return laps.some(l => l.lapNumber === lap.lapNumber && l.timeMs === lap.timeMs && l.startMs === lap.startMs) &&
    laps.every((l, i) => l.timeMs >= lap.timeMs && (i === 0 || (l.lapNumber > laps[i - 1].lapNumber &&
      l.startMs >= laps[i - 1].startMs + laps[i - 1].timeMs - 0.001)))
})
export type BestLap = z.infer<typeof lapSchema>
export type BestRecord = z.infer<typeof bestRecordSchema>
export type ResultRemoval = { results: number; notes: number; chapterNotes: number }
export type BestHistory = {
  source: string | null; layout: string | null; records: BestRecord[]
  aliases: string[]; overlapping: string[]; conflict: boolean
  held: string[]; coverage: 'extends' | 'overlap' | null
  // Preview for the current recording. The chosen save path is only known at commit time.
  removal: ResultRemoval | null
}
export type BestEdit = { action: 'delete' } | { action: 'date'; date: string | null }
  | { action: 'kart'; model: string | null } | { action: 'note'; note: string | null }

export function metadataOnly(change: BestEdit): boolean {
  return change.action === 'kart' || change.action === 'note'
}

export function dateOf(record: Pick<BestRecord, 'cameraUtc' | 'drivingDate'>): string | null {
  return record.drivingDate ?? record.cameraUtc?.slice(0, 10) ?? null
}

export function byTime(a: BestRecord, b: BestRecord): number {
  return a.lap.timeMs - b.lap.timeMs || a.source.localeCompare(b.source)
}

// Local annotations must leave active references and in-flight timing checks intact.
export function timingRecord({ kartModel, kartCandidates, note, noteCandidates, ...record }: BestRecord) {
  return record
}

export function sessionNotes(record: Pick<BestRecord, 'note' | 'noteCandidates'>): string[] {
  return record.note ? [record.note] : record.noteCandidates ?? []
}

export function kartModels(records: BestRecord[]): string[] {
  return [...new Set(records.flatMap(r => r.kartModel ? [r.kartModel] : r.kartCandidates ?? []))].sort()
}

type Session = Pick<BestRecord, 'source' | 'layout' | 'cameraUtc' | 'drivingDate'>

/** The previous session can differ from the fastest session on the previous day.
 * Never break a date or camera-time tie with lap pace or database order. */
export function previousSession(records: BestRecord[], current: Session): BestRecord | undefined {
  const date = dateOf(current)
  if (!date) return undefined
  const candidates = records.filter(r => r.layout === current.layout && r.source !== current.source && dateOf(r) && dateOf(r)! <= date)
  // An unordered same-day recording could be the nearest session. Do not skip it
  // and label another recording (even one on a previous day) as the last session.
  if (candidates.some(r => dateOf(r) === date && (current.drivingDate || r.drivingDate ||
      !current.cameraUtc || !r.cameraUtc || r.cameraUtc === current.cameraUtc))) return undefined
  const earlier = candidates.filter(r => dateOf(r)! < date || r.cameraUtc! < current.cameraUtc!)
  const latestDay = earlier.map(r => dateOf(r)!).sort().at(-1)
  if (!latestDay) return undefined
  const last = earlier.filter(r => dateOf(r) === latestDay)
  if (last.length === 1) return last[0]
  if (last.some(r => r.drivingDate || !r.cameraUtc)) return undefined
  last.sort((a, b) => b.cameraUtc!.localeCompare(a.cameraUtc!))
  return last[0].cameraUtc !== last[1].cameraUtc ? last[0] : undefined
}

// Only compare sessions that can actually be ordered. Manual dates don't imply
// a time of day, and the order in which files were saved conveys no such time.
export function earlierBest(records: BestRecord[], current: Session): BestRecord | undefined {
  const date = dateOf(current)
  if (!date) return undefined
  const others = records.filter(r => r.layout === current.layout && r.source !== current.source)
  if (current.cameraUtc && !current.drivingDate) {
    const earlier = others.filter(r => !r.drivingDate && r.cameraUtc && dateOf(r) === date && r.cameraUtc < current.cameraUtc!)
      .sort((a, b) => b.cameraUtc!.localeCompare(a.cameraUtc!) || byTime(a, b))[0]
    if (earlier) return earlier
  }
  return others.filter(r => dateOf(r) && dateOf(r)! < date)
    .sort((a, b) => dateOf(b)!.localeCompare(dateOf(a)!) || byTime(a, b))[0]
}
