import { z } from 'zod'
import { OUTLINE_SIZE, trackOutline } from './trackRecognition'
import { INVALID_CORNERS, resolveCorners } from '@shared/telemetry/corners'
import { cornersSchema, sectorMarkerSchema } from '@shared/project/schema'
import type { ProjectPayload, SectorMarker } from '@shared/types'
import { detectLapTiming, sameTimingLine } from '@shared/telemetry/laps'
import { computeTrackTiming, type TrackTimingModel } from '@shared/telemetry/trackTiming'

const key = 'telemetry-studio.tracks.v1'
const point = z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })
const trackSchema = z.object({
  name: z.string().trim().min(1).max(80),
  startFinish: point.extend({ interpolate: z.boolean().optional(), headingDeg: z.number().min(0).max(360).optional() }),
  startFinishRadiusM: z.number().min(3).max(40),
  sectorTiming: z.object({ s1: sectorMarkerSchema, s2: sectorMarkerSchema }),
  corners: cornersSchema.optional(),
  outline: z.object({ lengthM: z.number().min(50), points: z.array(point).length(OUTLINE_SIZE) }).optional()
})
export type Track = z.infer<typeof trackSchema>
type Timing = Pick<ProjectPayload, 'startFinish' | 'startFinishRadiusM' | 'crossingAdjustmentsMs' | 'ignoredCrossings' | 'excludedLaps' | 'sectorTiming' | 'corners'>
type TrackProject = Timing & Pick<ProjectPayload, 'imported'>
type Snapshot = { raw: string | null; tracks: Track[] }

export function captureTrack(name: string, project: Pick<Timing, 'startFinish' | 'startFinishRadiusM' | 'corners'>, gates: TrackTimingModel['gates'], route?: TrackTimingModel['route']): Track {
  if (!gates?.s1.anchor || !gates.s2.anchor) throw new Error('Unverified sector positions')
  // Freeze even automatic thirds in geographic coordinates. Never copy route samples or session edits.
  return trackSchema.parse({ name, startFinish: project.startFinish, startFinishRadiusM: project.startFinishRadiusM, sectorTiming: gates,
    ...(project.corners?.length ? { corners: project.corners } : {}),
    ...(route ? { outline: trackOutline(route) } : {}) })
}

export function readTracks(): Snapshot {
  const result = window.api.readTrackLibrary()
  if (!result) throw new Error('Cannot read tracks')
  const raw = result.raw ?? localStorage.getItem(key)
  const tracks = raw === null ? [] : z.array(trackSchema).parse(JSON.parse(raw))
  if (new Set(tracks.map(t => t.name)).size !== tracks.length) throw new Error('Duplicate track name')
  if (result.raw === null && raw !== null && !window.api.replaceTrackLibrary(null, raw)) {
    throw new Error('Track migration conflict')
  }
  return { raw, tracks }
}

export function writeTracks(previous: Snapshot, tracks: Track[]): Snapshot {
  const raw = JSON.stringify(tracks)
  if (!window.api.replaceTrackLibrary(previous.raw, raw)) throw new Error('Track library changed')
  return { raw, tracks }
}

function sameDetection(project: Timing, track: Track) {
  return sameTimingLine(project.startFinish, track.startFinish) && project.startFinishRadiusM === track.startFinishRadiusM
}

function sameMarker(current: SectorMarker, next: SectorMarker) {
  return current.lat === next.lat && current.lon === next.lon &&
    current.anchor?.progress === next.anchor?.progress && current.anchor?.headingDeg === next.anchor?.headingDeg
}

// Recognition already validated the raw laps. Only edits carried over on the
// same timing line can change the crossings used to project the saved gates.
export function suggestionError(project: TrackProject, track: Track): string | null {
  if (!track.corners?.length && !project.corners?.length && (!sameDetection(project, track) ||
      (!Object.keys(project.crossingAdjustmentsMs).length && !Object.keys(project.ignoredCrossings).length))) return null
  return planTrack(project, track).error ?? null
}

export function planTrack(project: TrackProject, track: Track) {
  const line = project.startFinish, same = sameDetection(project, track)
  const samples = project.imported.telemetry.samples
  const { crossings, excludedLapNumbers } = detectLapTiming(samples, track.startFinish, track.startFinishRadiusM,
    same ? project.crossingAdjustmentsMs : {}, same ? project.ignoredCrossings : {}, same ? project.excludedLaps : {})
  const model = computeTrackTiming(samples, crossings, track.sectorTiming, excludedLapNumbers)
  if (model.error) return { error: model.error } as const

  // Legacy configurations carry no corner instructions. Preserve the project's
  // pins and ask before replacing them with a different saved set.
  const corners = track.corners ?? project.corners ?? []
  if (!resolveCorners(model, track.startFinish, corners)) return { error: INVALID_CORNERS } as const
  const sameCorners = corners.length === (project.corners?.length ?? 0) && corners.every((corner, i) => {
    const old = project.corners![i]
    return old.name === corner.name && old.origin.lat === corner.origin.lat && old.origin.lon === corner.origin.lon &&
      sameMarker(old.entry, corner.entry) && sameMarker(old.exit, corner.exit)
  })
  const replacesCorners = !sameCorners && !!project.corners?.length
  const clearsEdits = !same && [project.crossingAdjustmentsMs, project.ignoredCrossings, project.excludedLaps]
    .some(edits => Object.keys(edits ?? {}).length > 0)
  const current = project.sectorTiming, proposed = track.sectorTiming
  const replacesMarkers = (['s1', 's2'] as const).some(key => current?.[key] && !sameMarker(current[key], proposed[key]))
  // The project save indicator compares references. Keep equivalent settings
  // intact, but switching from automatic thirds to fixed markers is an edit.
  const sameSectors = !!current?.s1 && !!current.s2 && !replacesMarkers
  const patch = {
    startFinish: same && line ? line : { ...track.startFinish }, startFinishRadiusM: track.startFinishRadiusM,
    ...(!sameCorners ? { corners: structuredClone(corners) } : {}),
    sectorTiming: sameSectors ? current : { s1: { ...proposed.s1 }, s2: { ...proposed.s2 } },
    ...(!same ? { crossingAdjustmentsMs: {}, ignoredCrossings: {}, excludedLaps: {} } : {})
  }
  return { patch, unchanged: same && sameSectors && sameCorners, replacesCorners, clearsEdits, replacesLine: !!line && !same, replacesMarkers } as const
}
