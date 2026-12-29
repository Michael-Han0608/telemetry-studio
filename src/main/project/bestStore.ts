import { createHash, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { bestRecordSchema, kartModels, kartModelSchema, metadataOnly, sessionNotes, sessionNoteSchema,
  timingRecord, type BestRecord, type BestHistory, type BestEdit, type ResultRemoval } from '../../shared/project/bestHistory'
import { parseTracks, type Track } from '../../shared/project/tracks'
import { bestInput, sameBestLine, verifiedBest } from '../../shared/telemetry/personalBest'
import { circuitDirection } from '../../shared/telemetry/trackDirection'
import { trackHeading } from '../../shared/telemetry/trackRecognition'
import type { ClipInfo, ProjectPayload } from '../../shared/types'
import { digest } from './snapshots'
import { referenceTarget, type ReferenceTarget } from '../../shared/project/reference'
import { canonical, competing, containedAt, heldSources, otherDirectoryPaths, projectKey, revisionSequence,
  savedSequence, sequence, sharesVideo } from './sessionRecording'

export { projectKey } from './sessionRecording'

// Keep chapter evidence separate from the whole-recording identity used by PB updates.
// Bounded reads also work for cameras without a creation time. This is a content sample,
// not a checksum of the entire video.
export async function videoSample(path: string): Promise<string> {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    if (!size) throw new Error('Empty video')
    const hash = createHash('sha256').update(String(size))
    const buf = Buffer.alloc(Math.min(size, 64 * 1024))
    const last = size - buf.length
    for (const position of new Set([0, Math.floor(last / 2), last])) {
      const { bytesRead } = await file.read(buf, 0, buf.length, position)
      if (bytesRead !== buf.length) throw new Error('Incomplete video sample')
      hash.update(buf)
    }
    return hash.digest('hex')
  } finally { await file.close() }
}

export function sharesChapter(current: ClipInfo[], source: ClipInfo[]) {
  return sharesVideo(sequence(current), sequence(source))
}

// Include only timing inputs. Sensor presentation, G-force and widget edits do not move a GPS fix.
export function gpsKey({ gps, log, input }: ReferenceTarget) {
  return digest(JSON.stringify([gps, log, input.durationMs,
    input.samples.map(p => [p.cts, p.lat, p.lon, p.speed2D])]))
}

type Times = (number | null)[]

// Keep the original hash format. The all-null key is both the legacy identity
// and the family of recordings with the same ordered paths and durations.
function recording(clips: ClipInfo[]) {
  if (!clips.length) throw new Error('Missing video')
  const inputs = clips.map(({ video }) => [canonical(video.path), video.durationMs])
  const key = (times: Times) => digest(JSON.stringify(inputs.map((input, i) => [...input, times[i] ?? null])))
  const times = clips.map(c => c.video.recordedUtcMs ?? null)
  const unknown = times.map(() => null)
  return { family: key(unknown), source: key(times), key, times, unknown, videos: sequence(clips) }
}

function compatible(a: Times, b: Times) {
  return a.every((time, i) => time === null || b[i] === null || time === b[i])
}

// Resolve both the read-only preview and the write against the same evidence.
// A missing timestamp may complete a unique match, never choose between takes.
function resolveRecording(input: ReturnType<typeof recording>, rows: BestRecord[]) {
  const { family, key, times, unknown } = input
  const candidates: { row: BestRecord; times: Times }[] = []
  for (const row of rows) {
    if (row.recording) {
      if (row.recording.family !== family) continue
      const stored = row.recording.times
      if (stored.length !== times.length || key(stored) !== row.source) throw new Error('Invalid recording identity')
      candidates.push({ row, times: stored })
    } else if (row.source === family) {
      candidates.push({ row, times: unknown })
    } else if (row.source === input.source) {
      candidates.push({ row, times })
    } else if (row.videos.length === times.length) {
      // Older multi-clip summaries only expose the first chapter's UTC.
      // Accept partial metadata only if the original digest matches exactly.
      const first = row.cameraUtc ? Date.parse(row.cameraUtc) : null
      const stored = [[first, ...times.slice(1)], [first, ...unknown.slice(1)]].find(t => key(t) === row.source)
      if (stored) candidates.push({ row, times: stored })
    }
  }
  const matches = candidates.filter(c => compatible(times, c.times))
  const merged = [...times]
  const dates = new Set<string>()
  for (const match of matches) {
    match.times.forEach((time, i) => { merged[i] ??= time })
    if (match.row.drivingDate) dates.add(match.row.drivingDate)
  }
  // Historical duplicates can be folded into one row unless their dates
  // disagree or an incomplete row could also belong to another recording.
  const conflict = dates.size > 1 || matches.some(m => !compatible(merged, m.times) ||
    candidates.some(c => !compatible(times, c.times) && compatible(m.times, c.times)))
  return { source: key(merged), recording: { family, times: merged }, conflict,
    aliases: matches.map(m => m.row.source), drivingDate: [...dates][0] ?? null }
}

// Plan from the same snapshot for the UI and the save. Preserve exact sequence aliases
// for reference validation. A covered chapter by itself is never an exact source.
function sessionPlan(input: ReturnType<typeof recording>, rows: BestRecord[], project?: string) {
  const identity = resolveRecording(input, rows)
  const parts = input.videos.parts.map((p, i) => ({ ...p, time: identity.recording.times[i] }))
  const videos = { ...input.videos, parts }
  const fragments: BestRecord[] = []
  // For each stored chapter i, i + offset is its position in the new sequence.
  // This includes exact aliases and the retained range of a shortened project.
  const related: { row: BestRecord; offset: number }[] = []
  const separate = new Set<string>()
  const times = [...identity.recording.times]
  let date: string | null = identity.drivingDate
  let blocked = false
  for (const row of rows) {
    if (identity.aliases.includes(row.source)) {
      related.push({ row, offset: 0 })
      continue
    }
    if (row.recording?.family === input.family) continue
    const saved = savedSequence(row)
    if (!competing(videos, saved)) {
      for (const key of otherDirectoryPaths(videos, saved)) separate.add(key)
      continue
    }
    // Only overwriting the original project may shorten its recording.
    const start = row.project === project ? containedAt(saved, videos) : -1
    const offset = start >= 0 ? -start : containedAt(videos, saved)
    if (start < 0) fragments.push(row)
    if ((start < 0 && offset < 0) || (date && row.drivingDate && row.drivingDate !== date)) {
      blocked = true
      continue
    }
    related.push({ row, offset })
    date ??= row.drivingDate
    saved.parts.forEach(({ time }, i) => {
      const index = offset + i
      if (index < 0 || index >= times.length) return
      if (time != null && times[index] != null && time !== times[index]) blocked = true
      times[index] ??= time
    })
  }
  return { identity, fragments, related, times, date, blocked, separate: [...separate].sort() }
}

// Include the *ordered* outline and exact measurement conditions. Rename, corners
// and sector edits cannot change the identity of a full lap.
function layoutKey(track: Track): string {
  const { lat, lon, interpolate, headingDeg } = track.startFinish
  // Preserve the exact historical key for unclassified tracks. A local venue/layout
  // may split an identity, but cannot collapse different geometry, direction or timing.
  const labels = track.profile ? [track.profile.venue, track.profile.layout] : []
  return digest(JSON.stringify([lat, lon, !!interpolate, headingDeg, track.startFinishRadiusM, track.outline, ...labels]))
}

function cameraUtc(utc: number | null): string | null {
  if (!utc || !Number.isFinite(new Date(utc).getTime())) return null
  return z.iso.datetime().safeParse(new Date(utc).toISOString()).data ?? null
}

export type VerifyBest = (...args: Parameters<typeof verifiedBest>) => Promise<ReturnType<typeof verifiedBest>>

function removalSummary(rows: BestRecord[], fragments: BestRecord[]): ResultRemoval {
  const chapters = new Set(fragments.map(row => row.source))
  let notes = 0, chapterNotes = 0
  for (const row of rows) {
    const count = sessionNotes(row).length
    notes += count
    if (chapters.has(row.source)) chapterNotes += count
  }
  return { results: rows.length, notes, chapterNotes }
}

export function openBestStore(db: DatabaseSync, readLibrary: () => string | null) {
  db.exec('CREATE TABLE IF NOT EXISTS personal_bests (source TEXT PRIMARY KEY, project TEXT UNIQUE NOT NULL, data TEXT NOT NULL)')
  const all = db.prepare('SELECT * FROM personal_bests ORDER BY source')
  const remove = db.prepare('DELETE FROM personal_bests WHERE source=?')
  const insert = db.prepare('INSERT INTO personal_bests VALUES(?, ?, ?)')
  db.exec('CREATE TABLE IF NOT EXISTS best_revisions (key TEXT PRIMARY KEY, token TEXT NOT NULL)')
  const mark = db.prepare('INSERT INTO best_revisions VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET token=excluded.token')
  const revision = db.prepare('SELECT token FROM best_revisions WHERE key=?')
  function reserve(entries: Pick<BestRecord, 'project' | 'source' | 'recording'>[]) {
    const token = randomUUID()
    const watch = new Set<string>()
    for (const { project, source, recording } of entries) {
      mark.run(project, token)
      mark.run(source, token)
      watch.add(project)
      watch.add(source)
      if (!recording) continue
      // Incomplete saves must see every later take at these paths. Fully timed
      // takes only compete with the same take or an incomplete save.
      const any = 'any:' + recording.family
      mark.run(any, token)
      if (recording.times.includes(null)) {
        mark.run(recording.family, token)
        watch.add(any)
      } else watch.add(recording.family)
    }
    const expected = [...watch].map(key => ({ key, token: revision.get(key)?.token }))
    return () => expected.every(r => revision.get(r.key)?.token === r.token)
  }
  // An exclusion can leave no row to observe. Index each take under its shared
  // paths and GoPro group, then watch only revisions which actually compete.
  // Same-family saves are already ordered by reserve(), including missing UTCs.
  const siblings = db.prepare(
    'SELECT DISTINCT r.key,r.token FROM best_revisions i JOIN best_revisions r ON r.key=i.token WHERE i.key GLOB ? ORDER BY r.key')
  function reserveChapters(input: ReturnType<typeof recording>) {
    const videos = revisionSequence(input.videos)
    const prefixes = new Set(videos.parts.map(p => 'chapter:' + p.pathKey + ':'))
    if (videos.group) prefixes.add('group:' + videos.group + ':')
    const take = 'take:' + input.source
    mark.run(take, JSON.stringify({ id: randomUUID(), family: input.family, videos }))
    for (const prefix of prefixes) mark.run(prefix + input.source, take)
    const versions = () => [...prefixes].flatMap(prefix => siblings.all(prefix + '*').filter(row => {
      const other = JSON.parse(String(row.token))
      return other.family !== input.family && competing(videos, other.videos)
    }))
    const expected = versions()
    return () => isDeepStrictEqual(versions(), expected)
  }
  function decode(row: ReturnType<typeof all.all>[number]): BestRecord {
    const record = bestRecordSchema.parse(JSON.parse(String(row.data)))
    if (row.source !== record.source || row.project !== record.project) throw new Error('Invalid best lap identity')
    return record
  }
  function write<T>(job: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const ok = job()
      db.exec('COMMIT')
      return ok
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  // Active references poll frequently. Invalidate the overlap check on this
  // connection's writes as well as commits by a second process or older app.
  const version = db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version')
  let checked: ReturnType<typeof version.get>
  let held = new Set<string>()
  const lookup = db.prepare('SELECT * FROM personal_bests WHERE source=?')
  return {
    lookup(source: string) {
      const state = version.get()
      if (!isDeepStrictEqual(checked, state)) {
        held = new Set(heldSources(all.all().map(decode)))
        checked = state
      }
      if (held.has(source)) return undefined
      const row = lookup.get(source)
      return row && decode(row)
    },
    read(clips: ClipInfo[], library: string | null, name?: string): BestHistory {
      if (readLibrary() !== library) throw new Error('Track library changed')
      const track = name && parseTracks(library).find(t => t.name === name)
      const records = all.all().map(decode)
      const input = recording(clips)
      const { identity, fragments, related, blocked } = sessionPlan(input, records)
      const { source, aliases, conflict } = identity
      const overlapping = records.filter(r => aliases.includes(r.source) || sharesVideo(input.videos, savedSequence(r))).map(r => r.source)
      const layout = track && track.outline && !track.profile?.pending ? layoutKey(track) : null
      const coverage = !fragments.length ? null : blocked || fragments.some(row => row.layout !== layout) ? 'overlap' : 'extends'
      const removal = !conflict && !blocked && related.length && coverage !== 'overlap' &&
        (related.length === 1 || related.every(({ row }) => row.layout === layout))
        ? removalSummary(related.map(({ row }) => row), fragments) : null
      return { source: conflict ? null : aliases.includes(source) ? source : aliases[0] ?? source, aliases, overlapping, conflict,
        layout, records, held: heldSources(records), coverage, removal }
    },
    edit(previous: BestRecord, change: BestEdit): boolean {
      const record = bestRecordSchema.parse(previous)
      if (change.action !== 'delete' && change.action !== 'date' && !metadataOnly(change)) return false
      return write(() => {
        // Compare the full original row under BEGIN IMMEDIATE. JSON key order
        // can vary when optional fields were edited in different sequences.
        const row = lookup.get(record.source)
        if (!row || !isDeepStrictEqual(decode(row), record)) return false
        if (change.action === 'kart') {
          delete record.kartCandidates
          if (change.model === null) delete record.kartModel
          else record.kartModel = kartModelSchema.parse(change.model)
        }
        if (change.action === 'note') {
          delete record.noteCandidates
          if (change.note === null) delete record.note
          else record.note = sessionNoteSchema.parse(change.note)
        }
        if (change.action === 'date') record.drivingDate = z.iso.date().nullable().parse(change.date)
        const result = change.action === 'delete'
          ? remove.run(record.source)
          : db.prepare('UPDATE personal_bests SET data=? WHERE source=?').run(JSON.stringify(record), record.source)
        if (result.changes !== 1) return false
        // The final save lock picks up annotations without superseding a pending exclusion.
        if (!metadataOnly(change)) reserve([record])
        return true
      })
    },
    async record(path: string, payload: ProjectPayload, verify: VerifyBest, mediaConflict?: () => void,
      confirmRemoval?: (summary: ResultRemoval) => Promise<boolean>): Promise<boolean> {
      const { clips, telemetry } = payload.imported
      const input = recording(clips), project = projectKey(path)
      function snapshot(records = all.all().map(decode)) {
        const rows = records.map(timingRecord)
        const plan = sessionPlan(input, rows, project)
        const affected = rows.filter(r => r.project === project || plan.identity.aliases.includes(r.source))
        // A project can be overwritten with unrelated footage. Never let removing its
        // row silently make a still-disputed chapter eligible for PB or references.
        const retiring = new Set([...affected, ...plan.fragments])
        const outside = rows.filter(r => !retiring.has(r)).map(savedSequence)
        const splitsOverlap = [...retiring].some(row => {
          const saved = savedSequence(row)
          // An exact project can supply missing directory evidence for a pair
          // already held by an older build. Keep the original chapter/time checks.
          if (input.videos.group && plan.identity.aliases.includes(row.source)) {
            saved.group ??= input.videos.group
            saved.otherDirectoryPaths = plan.separate
          }
          return outside.some(other => competing(saved, other))
        })
        return { ...plan, affected, splitsOverlap }
      }
      // Order every save before yielding to the worker, even when no row exists
      // or the later save produces byte-for-byte the same result. Never hold the
      // SQLite lock during lap verification.
      const { before, library, current } = write(() => {
        const before = snapshot()
        const recordingCurrent = reserve([{ project, source: input.source, recording: input }, ...before.affected])
        const chaptersCurrent = before.blocked || before.identity.conflict ? null : reserveChapters(input)
        return { before, library: readLibrary(), current: () => recordingCurrent() && (chaptersCurrent?.() ?? true) }
      })
      if (before.identity.conflict || before.splitsOverlap) return false
      const { fragments, related, times, date: drivingDate, separate } = before
      const source = input.key(times)
      const tracks = parseTracks(library)
      const canVerify = telemetry.gpsStream !== 'none' && tracks.some(t => t.outline && sameBestLine(payload, t))
      // Bind the submitted recording before yielding to lap calculation. A later
      // independent take may reuse these paths while the worker is busy. Never
      // downgrade existing evidence on a failed read, even on a deletion.
      const chapters = await Promise.all(clips.map(async ({ video }) => ({
        pathKey: projectKey(video.path), durationMs: video.durationMs,
        sample: await videoSample(video.path).catch(() => null)
      })))
      for (const { row, offset } of related) {
        if (row.recording?.chapters?.some((part, i) => {
          const current = chapters[offset + i]
          return current && (part.pathKey !== current.pathKey || part.durationMs !== current.durationMs ||
            (part.sample && part.sample !== current.sample))
        })) {
          mediaConflict?.()
          return false
        }
      }

      const result = canVerify ? await verify(bestInput(payload), tracks) : null
      // A separate, excluded subset has no history to change. Every actual
      // mutation (including a deletion) must pass the same overlap checks.
      if (before.blocked) return !result && !before.affected.length &&
        fragments.every(row => containedAt(savedSequence(row), input.videos) >= 0)
      const needsLayout = fragments.length > 0 || related.length > 1
      const evidence = result ?? (canVerify && needsLayout && Object.keys(payload.excludedLaps ?? {}).length
        ? await verify({ ...bestInput(payload), excludedLaps: {} }, tracks) : null)
      if (needsLayout && !evidence) return false
      let next: BestRecord | undefined
      if (evidence) {
        const track = tracks.find(t => t.name === evidence.name)
        if (!track?.outline || track.profile?.pending) throw new Error('Unverified layout')
        const layout = layoutKey(track)
        if (needsLayout && related.some(({ row }) => row.layout !== layout)) return false
        const prior = before.affected.find(row => row.source === source) ??
          before.affected.find(row => before.identity.aliases.includes(row.source)) ??
          (fragments.length === 1 ? fragments[0] : undefined)
        const sessionId = prior?.sessionId ?? prior?.source
        if (result) next = bestRecordSchema.parse({
          ...(sessionId && sessionId !== source ? { sessionId } : {}),
          source, project, recording: { family: input.family, times, chapters,
            ...(input.videos.group ? { group: input.videos.group } : {}),
            ...(separate.length ? { otherDirectoryPaths: separate } : {}) },
          layout, trackName: track.name, lengthM: track.outline.lengthM,
          ...(track.profile ? { profile: track.profile, direction: circuitDirection(track.outline) } : {}),
          headingDeg: trackHeading(track, track.outline), radiusM: track.startFinishRadiusM,
          interpolate: !!track.startFinish.interpolate, projectName: basename(path),
          videos: clips.map(c => basename(c.video.path)), gps: telemetry.gpsStream,
          log: telemetry.gpsStream === 'VBO' && telemetry.sources ? basename(telemetry.sources.log.fileName) : null,
          cameraUtc: cameraUtc(times[0]), drivingDate, lap: result.lap, gpsKey: gpsKey(referenceTarget(payload)), laps: result.laps
        })
      }
      const retiring = new Set([...before.affected, ...fragments].map(row => row.source))
      const carried = new Set(next ? related.map(({ row }) => row.source) : [])
      // Recheck both timing and the actual rows losing annotations. The timing snapshot
      // deliberately omits notes, including notes added while the worker was running.
      function finish(approved?: BestRecord[]): boolean | BestRecord[] {
        if (!current() || readLibrary() !== library) return false
        const latest = all.all().map(decode)
        if (!isDeepStrictEqual(before, snapshot(latest))) return false
        if (!fragments.length && isDeepStrictEqual(before.affected, next ? [next] : [])) return true
        const dropping = latest.filter(row => retiring.has(row.source) && !carried.has(row.source))
        if (approved) {
          if (!isDeepStrictEqual(approved, dropping)) return false
        } else if (dropping.some(row => sessionNotes(row).length)) return dropping
        if (next) {
          // Only verified aliases/chapters supply annotations, in recording order.
          // An unrelated project overwritten at the same path contributes nothing.
          const bySource = new Map(latest.map(row => [row.source, row]))
          const contributors = related.slice().sort((a, b) => a.offset - b.offset || a.row.source.localeCompare(b.row.source))
            .map(({ row }) => bySource.get(row.source)!)
          const models = kartModels(contributors)
          if (models.length === 1) next.kartModel = models[0]
          else if (models.length > 1) next.kartCandidates = models
          const notes = [...new Set(contributors.flatMap(sessionNotes))]
          if (notes.length === 1) next.note = notes[0]
          else if (notes.length > 1) next.noteCandidates = notes
        }
        for (const key of retiring) remove.run(key)
        if (next) insert.run(source, project, JSON.stringify(next))
        return true
      }
      const pending = write(() => finish())
      if (typeof pending === 'boolean') return pending
      // No write lock across the dialog. Consent applies only to this exact set of rows.
      if (!await confirmRemoval?.(removalSummary(pending, fragments))) return false
      return write(() => finish(pending)) === true
    }
  }
}
