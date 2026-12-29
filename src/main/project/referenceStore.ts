import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseTracks } from '../../shared/project/tracks'
import { referenceTarget, type ReferenceRequest, type ReferenceResult, type ReferenceTarget } from '../../shared/project/reference'
import type { alignReferenceLaps } from '../../shared/telemetry/referenceLaps'
import { gpsKey, projectKey, sharesChapter, videoSample } from './bestStore'
import { probeVideo, sameVideoFormat } from '../video/probe'
import { timingRecord, type BestRecord } from '../../shared/project/bestHistory'
import { loadProjectFromFile } from './persistence'
import { digest } from './snapshots'
import type { openTrackDatabase } from './trackDatabase'

type Database = ReturnType<typeof openTrackDatabase>
export type Align = (...args: Parameters<typeof alignReferenceLaps>) => Promise<ReturnType<typeof alignReferenceLaps>>

// Probe on every verification, even when the project already has camera timestamps.
// Compare with the persisted PB as well as the project. A successful stat alone cannot
// distinguish a different recording substituted at the same path.
async function verifyMedia(saved: ReferenceTarget, record: BestRecord) {
  for (const [i, { video }] of saved.clips.entries()) {
    const actual = await probeVideo(video.path)
    const expected = record.recording?.times[i] ?? (i === 0 && record.cameraUtc ? Date.parse(record.cameraUtc) : null)
    const sample = record.recording?.chapters?.[i]?.sample
    if (!sameVideoFormat(actual, video) || !(actual.durationMs > 0 && actual.fps > 0 && actual.width > 0 && actual.height > 0) ||
        (expected != null && actual.recordedUtcMs !== expected) ||
        (video.recordedUtcMs != null && actual.recordedUtcMs !== video.recordedUtcMs) ||
        (sample ? await videoSample(video.path) !== sample : expected == null)) return false
  }
  return true
}

/** Recents and an explicit file picker are the only path authorities. Neither the PB table
 * nor an imported project can specify a historical path to open. Never recover a backup
 * automatically here, as it may predate an exclusion. */
export function referenceStore(database: () => Database, recent: () => Promise<string[]>, align: Align) {
  const paths = new Map<string, string>()
  const remembered = new Map<string, { cache: string; videos: string[] }>()
  async function stamp(source: string, project: string, cache: string, videos: string[]) {
    const path = paths.get(project)
    if (!path) return null
    const files = await Promise.all([path, cache, ...videos].map(async file => {
      const s = await stat(file, { bigint: true })
      return [String(s.dev), String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs)]
    }))
    const db = database()
    const row = db.bests.lookup(source)
    return digest(JSON.stringify([db.read(), row && timingRecord(row), cache, files]))
  }
  return {
    remember(path: string) { paths.set(projectKey(path), path) },
    async unchanged(source: string, project: string, expected: string) {
      const saved = remembered.get(project)
      if (!saved) return false
      try { return expected === await stamp(source, project, saved.cache, saved.videos) }
      catch { return false }
    },
    async load(target: ReferenceTarget, request: ReferenceRequest, picked?: string): Promise<ReferenceResult> {
      const db = database(), raw = db.read()
      const { source, project, layout, link } = request
      const current = db.bests.read(target.clips, raw)
      const result = current.records.find(r => r.source === source)
      if (!result) return { kind: 'deleted' }
      if (result.project !== project || result.layout !== layout || current.held.includes(source)) return { kind: 'changed' }
      if (current.conflict || current.overlapping.includes(source)) return { kind: 'same' }
      if (target.gps === 'none') return { kind: 'current' }
      const targetGps = gpsKey(target)
      if (link && link.targetGps !== targetGps) return { kind: 'gps' }
      if (picked && projectKey(picked) !== project) return { kind: 'wrongFile' }
      const path = picked ?? paths.get(project) ?? (await recent()).find(p => projectKey(p) === project)
      if (!path) return { kind: 'missing' }
      paths.set(project, path)
      let file: string
      try { file = await readFile(path, 'utf8') } catch { return { kind: 'missing' } }
      let cache: string, before: string | null, saved: ReferenceTarget
      try {
        const { telemetryCacheFile, telemetryDigest } = JSON.parse(file)
        if (!telemetryDigest || basename(telemetryCacheFile) !== telemetryCacheFile) return { kind: 'cache' }
        cache = join(dirname(path), telemetryCacheFile)
        before = await stamp(source, project, cache, [])
        saved = referenceTarget(await loadProjectFromFile(path))
      } catch (error) {
        return { kind: error instanceof Error && error.message.startsWith('Source video not found:') ? 'media' : 'cache' }
      }
      const identity = db.bests.read(saved.clips, raw)
      if (identity.conflict || identity.aliases.length !== 1 || identity.source !== source) return { kind: 'changed' }
      const sourceGps = gpsKey(saved)
      if (sourceGps === targetGps || sharesChapter(target.clips, saved.clips)) return { kind: 'same' }
      if (result.gps !== saved.gps || result.log !== (saved.log ? basename(saved.log[0]) : null) ||
          (result.gpsKey && result.gpsKey !== sourceGps) || (link && link.sourceGps !== sourceGps)) return { kind: 'gps' }
      const videos = saved.clips.map(c => c.video.path)
      const initial = await stamp(source, project, cache, videos).catch(() => null)
      if (!initial) return { kind: 'changed' }
      if (!await verifyMedia(saved, result).catch(() => false)) return { kind: 'media' }
      const aligned = await align(target.input, saved.input, parseTracks(raw))
      if (aligned.kind !== 'ok') return aligned
      const history = db.bests.read(target.clips, raw, aligned.track)
      if (history.layout !== layout) return { kind: 'layout' }
      const latest = db.bests.lookup(source)
      if (!latest || !isDeepStrictEqual(result.lap, aligned.best) || !isDeepStrictEqual(timingRecord(result), timingRecord(latest)) ||
          history.conflict || history.held.includes(source) || history.overlapping.includes(source)) return { kind: 'changed' }
      const checked = await stamp(source, project, cache, videos).catch(() => null)
      if (checked !== initial || before !== await stamp(source, project, cache, []) || file !== await readFile(path, 'utf8')) return { kind: 'changed' }
      const choices = aligned.laps.map(({ lap, timing }) => ({
        link: { source, project, layout, sourceGps, targetGps, lapNumber: lap.lapNumber, startMs: lap.startMs, timeMs: lap.timeMs },
        sectors: [timing.s1! - timing.start, timing.s2! - timing.s1!, timing.end - timing.s2!]
      }))
      const selected = link && aligned.laps[choices.findIndex(c => isDeepStrictEqual(link, c.link))]
      if (link && !selected) return { kind: 'ineligible' }
      remembered.set(project, { cache, videos })
      return { kind: 'ok', name: result.projectName, choices, stamp: checked,
        active: selected && { timing: selected.timing, eligible: aligned.eligible } }
    }
  }
}
