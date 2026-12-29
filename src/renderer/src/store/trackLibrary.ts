import { parseTracks, trackSchema, type Track } from '@shared/project/tracks'
import { matchesForwardLap, recognizeTrack, trackOutline } from '@shared/telemetry/trackRecognition'
import { sameBestLine as sameDetection } from '@shared/telemetry/personalBest'
import { INVALID_CORNERS, resolveCorners } from '@shared/telemetry/corners'
export type { Track } from '@shared/project/tracks'
import type { ProjectPayload, SectorMarker } from '@shared/types'
import { detectLapTiming } from '@shared/telemetry/laps'
import { computeTrackTiming, type TrackTimingModel } from '@shared/telemetry/trackTiming'

const key = 'telemetry-studio.tracks.v1'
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

// A provisional profile can be inspected, never used as a shortcut around a GPS veto.
export function candidateTrack(project: TrackProject, useAuto: boolean) {
  if (!project.startFinish) return null
  const samples = project.imported.telemetry.samples
  const detected = detectLapTiming(samples, project.startFinish, project.startFinishRadiusM,
    project.crossingAdjustmentsMs, project.ignoredCrossings, project.excludedLaps)
  const model = computeTrackTiming(samples, detected.crossings, useAuto ? undefined : project.sectorTiming, detected.excludedLapNumbers)
  if (!model.gates || !model.curves.length) return null
  const track = captureTrack('GPS', project, model.gates, model.route)
  const check = planTrack(project, track)
  if (check.error) return null
  return { track, laps: model.curves.length, verified: recognizeTrack(samples, [track]).kind === 'match' }
}

export function canReplaceTrack(previous: Track, next: Track, project?: TrackProject): boolean {
  if (previous.profile?.venue !== next.profile?.venue || previous.profile?.layout !== next.profile?.layout ||
      previous.profile?.pending !== next.profile?.pending) return false
  if (!next.outline || !sameDetection(previous, next)) return false
  if (previous.outline) return JSON.stringify(previous.outline) === JSON.stringify(next.outline)
  // An unlocked timing line can be shared by both directions. Verify the old
  // ordered gates and any corner anchors against the actual recording.
  if (project) return !planTrack(project, { ...previous, outline: next.outline }).error
  return sameMarker(previous.sectorTiming.s1, next.sectorTiming.s1) &&
    sameMarker(previous.sectorTiming.s2, next.sectorTiming.s2)
}

export function confirmLegacyUpgrade(project: TrackProject, previous: Track, captured: Track, confirm: () => boolean) {
  if (previous.outline || !canReplaceTrack(previous, captured, project)) return { kind: 'incompatible' } as const
  if (!confirm()) return { kind: 'cancelled' } as const
  return { kind: 'upgrade', track: { ...previous, outline: captured.outline } } as const
}

export function readTracks(): Snapshot {
  const result = window.api.readTrackLibrary()
  if (!result) throw new Error('Cannot read tracks')
  const raw = result.raw ?? localStorage.getItem(key)
  const tracks = parseTracks(raw)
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

function sameMarker(current: SectorMarker, next: SectorMarker) {
  return current.lat === next.lat && current.lon === next.lon &&
    current.anchor?.progress === next.anchor?.progress && current.anchor?.headingDeg === next.anchor?.headingDeg
}

export function allUsableLapsExcluded(model: TrackTimingModel): boolean {
  return !model.curves.length && model.laps.some(lap => lap.excluded && lap.completed &&
    !lap.reason && lap.s1 !== null && lap.s2 !== null)
}

export const ALL_LAPS_EXCLUDED = 'All usable laps are excluded. Restore at least one in Lap results.'

// Only edits retained under the proposed line can change which laps are usable.
export function suggestionError(project: TrackProject, track: Track): string | null {
  if (!track.corners?.length && !project.corners?.length && (!sameDetection(project, track) ||
      (!Object.keys(project.crossingAdjustmentsMs).length && !Object.keys(project.ignoredCrossings).length &&
       !Object.keys(project.excludedLaps ?? {}).length))) return null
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
  if (track.profile?.pending) return { error: 'This candidate still needs layout confirmation.' } as const
  if (track.outline && !matchesForwardLap(track.outline, model.route)) {
    return { error: 'GPS does not verify this layout and direction.' } as const
  }
  if (allUsableLapsExcluded(model)) return { error: ALL_LAPS_EXCLUDED } as const
  if (track.outline && !model.curves.length) return { error: 'No usable complete timing lap.' } as const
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
