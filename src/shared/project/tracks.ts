import { z } from 'zod'
import { OUTLINE_SIZE } from '../telemetry/trackRecognition'
import { cornersSchema, sectorMarkerSchema } from './schema'

const point = z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })
// A local label is only a partition of the measured route, never proof of a GPS match.
export const profileSchema = z.strictObject({
  venue: z.string().trim().min(1).max(40),
  layout: z.string().trim().min(1).max(40),
  pending: z.boolean()
})
export type TrackProfile = z.infer<typeof profileSchema>

export const trackSchema = z.object({
  profile: profileSchema.optional(),
  name: z.string().trim().min(1).max(80),
  startFinish: point.extend({ interpolate: z.boolean().optional(), headingDeg: z.number().min(0).max(360).optional() }),
  startFinishRadiusM: z.number().min(3).max(40),
  sectorTiming: z.object({ s1: sectorMarkerSchema, s2: sectorMarkerSchema }),
  corners: cornersSchema.optional(),
  outline: z.object({ lengthM: z.number().min(50), points: z.array(point).length(OUTLINE_SIZE) }).optional()
})
export type Track = z.infer<typeof trackSchema>

export function parseTracks(raw: string | null): Track[] {
  const tracks = raw === null ? [] : z.array(trackSchema).parse(JSON.parse(raw))
  if (new Set(tracks.map(t => t.name)).size !== tracks.length) throw new Error('Duplicate track name')
  return tracks
}
