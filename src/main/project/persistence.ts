import { readFile } from 'fs/promises'
import { backupPath, digest, queueProject, readProjectInputs, saveSnapshot } from './snapshots'
import { existsSync } from 'fs'
import { basename } from 'path'
import { v4 as uuidv4 } from 'uuid'
import { parseProjectFile, telemetryDataSchema, type ProjectFile } from '../../shared/project/schema'
import type { ProjectPayload, WidgetInstance } from '../../shared/types'
import { findLrvSibling } from '../video/lrv'
import { probeVideo, sameVideoFormat } from '../video/probe'
import { filterGpsTrack, GPS_TRACK_FILTER_VERSION } from '../../shared/telemetry/gpsTrackFilter'
import { crossingReferences, legacyLapCrossingsForMigration, remapCrossingEdits } from '../../shared/telemetry/laps'

export async function saveProjectToFile(projectPath: string, payload: ProjectPayload): Promise<void> {
  return queueProject(projectPath, () => saveProject(projectPath, payload))
}

async function saveProject(projectPath: string, payload: ProjectPayload): Promise<void> {
  const id = uuidv4()
  const raw = JSON.stringify(payload.imported.telemetry)
  telemetryDataSchema.parse(JSON.parse(raw))
  const project: ProjectFile = {
    version: 2,
    reference: payload.reference,
    id,
    clips: payload.imported.clips,
    telemetryCacheFile: basename(projectPath) + '.' + id + '.telemetry.json',
    telemetryDigest: digest(raw),
    gpsTrackFilterVersion: GPS_TRACK_FILTER_VERSION,
    widgets: payload.widgets as ProjectFile['widgets'],
    startFinish: payload.startFinish,
    corners: payload.corners,
    sectorTiming: payload.sectorTiming ?? { s1: null, s2: null },
    excludedLaps: payload.excludedLaps ?? {},
    startFinishRadiusM: payload.startFinishRadiusM,
    crossingAdjustmentsMs: payload.crossingAdjustmentsMs,
    crossingReferenceTimes: payload.startFinish
      ? crossingReferences(payload.imported.telemetry.samples, payload.startFinish, payload.startFinishRadiusM) : [],
    ignoredCrossings: payload.ignoredCrossings,
    trimStartMs: payload.trimStartMs,
    trimEndMs: payload.trimEndMs,
    defaultFontFamily: payload.defaultFontFamily
  }

  parseProjectFile(JSON.parse(JSON.stringify(project)))
  await saveSnapshot(projectPath, project, raw)
}

export async function loadProjectFromFile(projectPath: string): Promise<ProjectPayload> {
  return queueProject(projectPath, () => openProject(projectPath))
}

export async function loadWithRecovery(path: string, confirm: () => Promise<boolean>): Promise<ProjectPayload> {
  return queueProject(path, async () => {
    try { return await openProject(path) }
    catch (error) {
      const backup = await openProject(backupPath(path)).catch(() => null)
      if (backup && await confirm()) return backup
      throw error
    }
  })
}

async function openProject(projectPath: string): Promise<ProjectPayload> {
  const rawProject = JSON.parse(await readFile(projectPath, 'utf-8'))
  const project = parseProjectFile(rawProject)

  const clips = project.clips.map((clip) => ({
    ...clip,
    video: {
      ...clip.video,
      // Older .gpo files predate the sidecar field, and users can also move/copy a project after
      // saving it. Re-discover a matching LRV beside the source when loading so those projects
      // receive the same format-error fallback as a fresh import; export still uses video.path.
      lrvPath: clip.video.lrvPath && existsSync(clip.video.lrvPath) ? clip.video.lrvPath : findLrvSibling(clip.video.path)
    }
  }))

  const telemetry = await readProjectInputs(projectPath, project)
  // Recover the same camera metadata as a fresh import for pre-UTC projects.
  // Keep the migration in memory and never replace a timestamp from the file.
  for (const { video } of clips) {
    if (video.recordedUtcMs !== undefined) continue
    try {
      const actual = await probeVideo(video.path)
      if (actual.recordedUtcMs && sameVideoFormat(actual, video)) {
        video.recordedUtcMs = actual.recordedUtcMs
      }
    } catch { /* Camera metadata is optional. The verified project and cache remain usable. */ }
  }
  const originalCrossings = project.crossingReferenceTimes ?? (project.startFinish
    ? legacyLapCrossingsForMigration(telemetry.samples, project.startFinish, project.startFinishRadiusM) : [])
  // Already-filtered caches must round-trip without reclassification, including packets that spill
  // across a chapter boundary. Legacy migration matches import's per-clip filtering so a shorter
  // chapter cannot become a competing branch of a longer one. Keep migration in memory.
  if (project.gpsTrackFilterVersion !== GPS_TRACK_FILTER_VERSION) {
    const cachedSamples = telemetry.samples
    telemetry.samples = clips.length > 1
      ? clips.flatMap((clip, i) => {
          // The next chapter's start is exclusive. The final packet can reach or slightly exceed the
          // video end, so do not truncate the last chapter's GPS samples to its video duration.
          const endCts = clips[i + 1]?.startOffsetMs ?? Infinity
          return filterGpsTrack(cachedSamples.filter((s) => s.cts >= clip.startOffsetMs && s.cts < endCts)).samples
        })
      : filterGpsTrack(cachedSamples).samples
  }

  // Corrections are indexed by RAW detection order. If cleanup removes an early false crossing,
  // retain later corrections only at the same timestamp, never at their now-shifted old index.
  const crossings = project.startFinish
    ? crossingReferences(telemetry.samples, project.startFinish, project.startFinishRadiusM) : []

  return {
    imported: { clips, telemetry },
    reference: project.reference,
    widgets: project.widgets as WidgetInstance[],
    startFinish: project.startFinish,
    corners: project.corners,
    sectorTiming: project.sectorTiming,
    // Timestamp pairs match only their original interval; no raw-index migration is needed.
    excludedLaps: project.excludedLaps,
    startFinishRadiusM: project.startFinishRadiusM,
    ...remapCrossingEdits(originalCrossings, crossings, project.crossingAdjustmentsMs, project.ignoredCrossings),
    trimStartMs: project.trimStartMs,
    trimEndMs: project.trimEndMs,
    defaultFontFamily: project.defaultFontFamily
  }
}
