import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { probeVideo } from '../video/probe'
import { referenceTarget, type ReferenceResult } from '../../shared/project/reference'
import type { ProjectFile } from '../../shared/project/schema'
import type { Track } from '../../shared/project/tracks'
import { lapExclusionKey } from '../../shared/telemetry/lapSelection'
import { verifiedBest } from '../../shared/telemetry/personalBest'
import { alignReferenceLaps } from '../../shared/telemetry/referenceLaps'
import { trackOutline } from '../../shared/telemetry/trackRecognition'
import type { ProjectPayload } from '../../shared/types'
import { gpsKey } from './bestStore'
import { loadProjectFromFile, saveProjectToFile } from './persistence'
import { referenceStore, type Align } from './referenceStore'
import { backupPath, digest } from './snapshots'
import { openTrackDatabase } from './trackDatabase'

vi.mock('../video/probe', async importOriginal => ({
  ...await importOriginal<typeof import('../video/probe')>(), probeVideo: vi.fn()
}))

beforeEach(() => {
  vi.mocked(probeVideo).mockReset().mockImplementation(async path => ({
    fileName: 'source.mp4', path, recordedUtcMs: Date.UTC(2025, 0, 1), durationMs: 300000, fps: 25,
    width: 1280, height: 720, codec: 'h264', pixFmt: 'yuv420p', hasAudio: false, lrvPath: null
  }))
})

const point = (i: number) => ({ lat: .00072 * Math.sin(i * Math.PI / 120),
  lon: .00072 * (Math.cos(i * Math.PI / 120) - 1) })
const track: Track = { name: 'Loop', startFinish: point(0), startFinishRadiusM: 15,
  sectorTiming: { s1: point(80), s2: point(160) },
  outline: trackOutline(Array.from({ length: 241 }, (_, i) => point(i))) }
const verify = async (...args: Parameters<typeof verifiedBest>) => verifiedBest(...args)
const align: Align = async (...args) => alignReferenceLaps(...args)

async function recording(dir: string, name: 'source' | 'current') {
  const fileName = name + '.mp4', path = join(dir, fileName), project = join(dir, name + '.gpo')
  const recordedUtcMs = Date.UTC(2025, 0, name === 'source' ? 1 : 2)
  writeFileSync(path, name)
  // Same duration and layout. Source laps take 60, 62.4 and 57.6 s, current laps all take 60 s.
  const samples = Array.from({ length: 1201 }, (_, i) => ({ ...point(i),
    cts: i * 250 + (name === 'source' ? Math.max(0, Math.min(i - 480, 960 - i)) * 10 : 0),
    speed2D: 9, speed3D: 9, altitude: 0 }))
  const payload: ProjectPayload = {
    imported: { clips: [{ startOffsetMs: 0, video: { path, fileName, recordedUtcMs,
      durationMs: 300000, fps: 25, width: 1280, height: 720, codec: 'h264', pixFmt: 'yuv420p',
      hasAudio: false, lrvPath: null } }],
      telemetry: { deviceName: 'camera', gpsStream: 'GPS5', samples, videoDurationMs: 300000,
        accel: [], gyro: [], gravity: [] } },
    widgets: [], startFinish: track.startFinish, startFinishRadiusM: track.startFinishRadiusM,
    crossingAdjustmentsMs: {}, ignoredCrossings: {}, trimStartMs: 0, trimEndMs: 300000, defaultFontFamily: 'formula1'
  }
  await saveProjectToFile(project, payload)
  return { path: project, payload: await loadProjectFromFile(project) }
}

function manifest(path: string): ProjectFile { return JSON.parse(readFileSync(path, 'utf8')) }
function cache(path: string) { return join(dirname(path), manifest(path).telemetryCacheFile) }
function success(result: ReferenceResult) {
  if (result.kind !== 'ok') throw new Error('Unexpected reference result: ' + result.kind)
  return result
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ts-reference-')), file = join(dir, 'tracks.sqlite')
  let db = openTrackDatabase(file)
  onTestFinished(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const source = await recording(dir, 'source'), current = await recording(dir, 'current')
  expect(db.replace(null, JSON.stringify([track]))).toBe(true)
  expect(await db.bests.record(source.path, source.payload, verify)).toBe(true)
  const target = referenceTarget(current.payload)
  const [row] = db.bests.read(target.clips, db.read(), track.name).records
  const request = { source: row.source, project: row.project, layout: row.layout }
  const makeStore = (recent = [source.path], run = align) => referenceStore(() => db, async () => recent, run)
  const store = makeStore()
  const unchanged = (stamp: string) => store.unchanged(row.source, row.project, stamp)
  async function choose() {
    const result = success(await store.load(target, request))
    const choice = result.choices.find(c => c.link.lapNumber === 2)
    if (!choice) throw new Error('Missing non-PB lap')
    return { ...request, link: choice.link }
  }
  function restart() {
    db.close()
    db = openTrackDatabase(file)
    return makeStore()
  }
  return { db, file, row, source, current, target, request, store, makeStore, unchanged, choose, restart }
}

describe('cross-project reference store', () => {
  it('ignores local notes during alignment, polling and reopening while still detecting result removal', async () => {
    const { db, file, source, current, row, target, store, makeStore, choose, unchanged, restart } = await fixture()
    await db.bests.record(current.path, current.payload, verify)
    const selected = await choose()
    const original = success(await store.load(target, selected))
    const sourceFiles = [source.path, cache(source.path)].map(p => readFileSync(p))
    const note = 'Local only\n赛道练习'
    const { source: id } = db.bests.read(target.clips, db.read())
    expect(db.bests.edit(db.bests.lookup(id!)!, { action: 'note', note })).toBe(true)
    const pending = makeStore([source.path], async (...args) => {
      const second = openTrackDatabase(file)
      try { expect(second.bests.edit(row, { action: 'note', note })).toBe(true) }
      finally { second.close() }
      return align(...args)
    })
    expect(success(await pending.load(target, selected))).toEqual(original)
    expect(await unchanged(original.stamp)).toBe(true)
    expect(db.bests.edit(db.bests.lookup(row.source)!, { action: 'note', note: null })).toBe(true)
    expect(await unchanged(original.stamp)).toBe(true)
    expect([source.path, cache(source.path)].map(p => readFileSync(p))).toEqual(sourceFiles)
    await saveProjectToFile(current.path, { ...current.payload, reference: selected.link })
    expect(manifest(current.path).reference).toEqual(selected.link)
    expect(readFileSync(current.path, 'utf8')).not.toContain('Local only')
    const reopened = await loadProjectFromFile(current.path)
    const next = restart()
    expect(success(await next.load(referenceTarget(reopened), { ...selected, link: reopened.reference }))).toEqual(original)
    const second = openTrackDatabase(file)
    try { expect(second.bests.edit(row, { action: 'delete' })).toBe(true) }
    finally { second.close() }
    expect(await next.unchanged(row.source, row.project, original.stamp)).toBe(false)
    expect(await next.load(target, selected)).toEqual({ kind: 'deleted' })
  })

  it('keeps the same chosen lap across unknown and different models, concurrent relabelling and restart', async () => {
    const { db, file, source, current, row, target, store, makeStore, choose, unchanged, restart } = await fixture()
    await db.bests.record(current.path, current.payload, verify)
    const chosen = await choose()
    const original = success(await store.load(target, chosen))
    const read = () => db.bests.read(target.clips, db.read(), track.name)
    const targetRow = read().records.find(r => r.source === read().source)!
    expect(db.bests.edit(row, { action: 'kart', model: 'A' })).toBe(true)
    expect(await unchanged(original.stamp)).toBe(true)
    expect(success(await store.load(target, chosen))).toEqual(original)
    expect(db.bests.edit(targetRow, { action: 'kart', model: 'B' })).toBe(true)
    expect(success(await store.load(target, chosen))).toEqual(original)
    const pending = makeStore([source.path], async (...args) => {
      const second = openTrackDatabase(file)
      try { expect(second.bests.edit(db.bests.lookup(row.source)!, { action: 'kart', model: 'C' })).toBe(true) }
      finally { second.close() }
      return align(...args)
    })
    expect(success(await pending.load(target, chosen))).toEqual(original)
    expect(await unchanged(original.stamp)).toBe(true)
    await saveProjectToFile(current.path, { ...current.payload, reference: chosen.link })
    expect(manifest(current.path).reference).toEqual(chosen.link)
    expect(JSON.stringify(manifest(current.path))).not.toContain('kartModel')
    const reopened = await loadProjectFromFile(current.path)
    expect(success(await restart().load(referenceTarget(reopened), { ...chosen, link: reopened.reference }))).toEqual(original)
  })

  it('pauses active and reopened references when another writer adds an overlapping legacy session', async () => {
    const { db, file, target, row, store, request, unchanged, choose } = await fixture()
    const selected = await choose()
    const active = success(await store.load(target, selected))
    expect(await unchanged(active.stamp)).toBe(true)
    const duplicate = { ...row, source: row.recording!.family, project: digest('duplicate'),
      projectName: 'older.gpo', cameraUtc: null, recording: undefined, laps: undefined }
    const second = new DatabaseSync(file)
    second.prepare('INSERT INTO personal_bests VALUES(?,?,?)').run(duplicate.source, duplicate.project, JSON.stringify(duplicate))
    second.close()
    const history = db.bests.read(target.clips, db.read())
    expect(history.held.sort()).toEqual([row.source, duplicate.source].sort())
    expect(await unchanged(active.stamp)).toBe(false)
    expect(await store.load(target, request)).toEqual({ kind: 'changed' })
    expect(await store.load(target, selected)).toEqual({ kind: 'changed' })
    expect(db.bests.edit(history.records.find(r => r.source === duplicate.source)!, { action: 'delete' })).toBe(true)
    expect((await store.load(target, selected)).kind).toBe('ok')
  })

  it('never reactivates a chapter reference by retiring only the full session with a conflicting date', async () => {
    const { db, file, target, row, source, store, choose, restart } = await fixture()
    const selected = await choose()
    const full = structuredClone(source.payload)
    const clip = full.imported.clips[0]
    full.imported.clips.push({ startOffsetMs: clip.video.durationMs, video: { ...clip.video, path: join(dirname(file), 'extra.mp4') } })
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    const [complete] = db.bests.read(target.clips, db.read()).records
    expect(db.bests.edit(complete, { action: 'date', date: '2025-01-03' })).toBe(true)
    row.drivingDate = '2025-01-04'
    const raw = new DatabaseSync(file)
    raw.prepare('INSERT INTO personal_bests VALUES(?,?,?)').run(row.source, row.project, JSON.stringify(row))
    raw.close()
    expect(await store.load(target, selected)).toEqual({ kind: 'changed' })
    full.excludedLaps = Object.fromEntries(complete.laps!.map(l => [lapExclusionKey(l.startMs, l.startMs + l.timeMs), true]))
    expect(await db.bests.record('full.gpo', full, verify)).toBe(false)
    full.imported.telemetry.gpsStream = 'none'
    expect(await db.bests.record('full.gpo', full, verify)).toBe(false)
    expect(await restart().load(target, selected)).toEqual({ kind: 'changed' })
  })

  it('resolves a selected slower lap again after restarting with only its summary on disk', async () => {
    const { target, source, current, row, store, request, unchanged, restart } = await fixture()
    expect(row.lap).toMatchObject({ lapNumber: 3, timeMs: 57600 })
    expect(await unchanged('unseen')).toBe(false)
    const list = success(await store.load(target, request))
    expect(list.active).toBeUndefined()
    expect(list.choices.map(c => c.link.lapNumber)).toEqual([3, 1, 2])
    const { link, sectors } = list.choices[2]
    expect(link).toEqual({ ...request, sourceGps: gpsKey(referenceTarget(source.payload)), targetGps: gpsKey(target),
      lapNumber: 2, startMs: 120000, timeMs: 62400 })
    expect(link.sourceGps).not.toBe(link.targetGps)
    expect(sectors).toHaveLength(3)
    expect(sectors.reduce((a, b) => a + b)).toBeCloseTo(link.timeMs)
    const selected = success(await store.load(target, { ...request, link }))
    expect(selected.active?.timing).toMatchObject({ lapNumber: 2, start: 120000, end: 182400, completed: true })
    expect(selected.active?.timing.distances.length).toBeGreaterThan(1)
    expect(await unchanged(selected.stamp)).toBe(true)
    expect(await unchanged('wrong')).toBe(false)

    const old = manifest(current.path), oldCache = readFileSync(cache(current.path), 'utf8')
    expect(old).not.toHaveProperty('reference')
    await saveProjectToFile(current.path, { ...current.payload, reference: link })
    const saved = manifest(current.path), raw = readFileSync(cache(current.path), 'utf8')
    // The schema may reorder sample fields on load. Compare the data and check the new digest separately.
    expect(JSON.parse(raw)).toEqual(JSON.parse(oldCache))
    expect(saved).toEqual({ ...old, id: saved.id, telemetryCacheFile: saved.telemetryCacheFile,
      telemetryDigest: digest(raw), reference: link })
    const fresh = restart(), reopened = await loadProjectFromFile(current.path)
    expect(reopened.reference).toEqual(link)
    expect(await fresh.unchanged(row.source, row.project, selected.stamp)).toBe(false)
    const loaded = success(await fresh.load(referenceTarget(reopened), { ...request, link: reopened.reference }))
    expect(loaded.active).toEqual(selected.active)
    expect(await fresh.unchanged(row.source, row.project, loaded.stamp)).toBe(true)
  })

  it('loads a pre-reference v2 project but rejects extra source paths embedded in a link', async () => {
    const { current, source, choose } = await fixture()
    const old = manifest(current.path)
    delete old.crossingReferenceTimes
    writeFileSync(current.path, JSON.stringify(old))
    const legacy = await loadProjectFromFile(current.path)
    expect(legacy.reference).toBeUndefined()
    expect(legacy.imported).toEqual(current.payload.imported)
    const { link } = await choose()
    writeFileSync(current.path, JSON.stringify({ ...old, reference: { ...link, path: source.path } }))
    await expect(loadProjectFromFile(current.path)).rejects.toThrow()
  })

  it('rejects a stale PB index and never substitutes the PB for an excluded selected lap', async () => {
    const { db, source, target, store, request, choose, unchanged } = await fixture()
    const picked = await choose(), { startMs, timeMs } = picked.link
    const selected = success(await store.load(target, picked))
    await saveProjectToFile(source.path, { ...source.payload,
      excludedLaps: { [lapExclusionKey(startMs, startMs + timeMs)]: true } })
    expect(await unchanged(selected.stamp)).toBe(false)
    expect(await store.load(target, picked)).toEqual({ kind: 'changed' })
    expect(await db.bests.record(source.path, await loadProjectFromFile(source.path), verify)).toBe(true)
    expect(await store.load(target, picked)).toEqual({ kind: 'ineligible' })
    const list = success(await store.load(target, request))
    expect(list.choices.map(c => c.link.lapNumber)).toEqual([3, 1])
    expect(list.active).toBeUndefined()
  })

  it('requires the correct recent or explicitly located file and checks the recording at that path', async () => {
    const { source, current, target, request, makeStore } = await fixture()
    const store = makeStore([current.path])
    expect(await store.load(target, request)).toEqual({ kind: 'missing' })
    expect(await store.load(target, request, current.path)).toEqual({ kind: 'wrongFile' })
    expect(await store.load(target, request)).toEqual({ kind: 'missing' })
    expect((await store.load(target, request, source.path)).kind).toBe('ok')
    expect((await store.load(target, request)).kind).toBe('ok')
    await saveProjectToFile(source.path, current.payload)
    expect(await store.load(target, request)).toEqual({ kind: 'changed' })
  })

  it.each([
    ['missing project', 'missing'], ['missing cache', 'cache'], ['corrupt cache', 'cache'],
    ['missing digest', 'cache'], ['missing video', 'media']
  ])('invalidates a loaded reference on %s without restoring an older snapshot', async (fault, kind) => {
    const { store, target, request, source, unchanged } = await fixture()
    await saveProjectToFile(source.path, source.payload)
    await loadProjectFromFile(backupPath(source.path))
    const { stamp } = success(await store.load(target, request))
    switch (fault) {
      case 'missing project': unlinkSync(source.path); break
      case 'missing cache': unlinkSync(cache(source.path)); break
      case 'corrupt cache': appendFileSync(cache(source.path), ' '); break // Valid JSON, wrong digest.
      case 'missing digest': {
        const raw = manifest(source.path)
        delete raw.telemetryDigest
        writeFileSync(source.path, JSON.stringify(raw))
        break
      }
      case 'missing video': unlinkSync(source.payload.imported.clips[0].video.path); break
    }
    expect(await unchanged(stamp)).toBe(false)
    expect(await store.load(target, request)).toEqual({ kind })
  })

  it('does not transfer a saved reference to a new venue or layout with identical geometry', async () => {
    const { db, store, target, choose } = await fixture()
    const selected = await choose()
    const original = db.read()
    for (const pending of [false, true]) {
      const raw = JSON.stringify([{ ...track, profile: { venue: 'Park', layout: 'Other', pending } }])
      expect(db.replace(db.read(), raw)).toBe(true)
      expect(await store.load(target, selected)).toEqual({ kind: 'layout' })
    }
    expect(db.replace(db.read(), original!)).toBe(true)
    expect((await store.load(target, selected)).kind).toBe('ok')
  })

  it('rejects a deleted PB even if the reference project and cache are still readable', async () => {
    const { db, row, source, store, target, choose, unchanged } = await fixture()
    const picked = await choose()
    const { stamp } = success(await store.load(target, picked))
    expect(db.bests.edit(row, { action: 'delete' })).toBe(true)
    expect(await unchanged(stamp)).toBe(false)
    expect(await store.load(target, picked, source.path)).toEqual({ kind: 'deleted' })
  })

  it('checks both GPS keys even if the lap times and recording identities have not changed', async () => {
    const { db, row, source, target, store, request, choose } = await fixture()
    const picked = await choose()
    target.input.samples[10].cts += 1
    expect(await store.load(target, picked)).toEqual({ kind: 'gps' })
    target.input.samples[10].cts -= 1
    source.payload.imported.telemetry.samples[10].cts += 1
    await saveProjectToFile(source.path, source.payload)
    expect(await store.load(target, request)).toEqual({ kind: 'gps' })
    expect(await db.bests.record(source.path, await loadProjectFromFile(source.path), verify)).toBe(true)
    expect(db.bests.lookup(row.source)?.lap).toEqual(row.lap)
    expect(await store.load(target, picked)).toEqual({ kind: 'gps' })
    const updated = await choose()
    expect(updated.link.sourceGps).not.toBe(picked.link.sourceGps)
    expect(success(await store.load(target, updated)).active?.timing.lapNumber).toBe(2)
  })

  it('blocks self-reference by recording or by identical GPS under different video metadata', async () => {
    const { store, source, target, request } = await fixture()
    const historical = referenceTarget(source.payload)
    expect(gpsKey(target)).not.toBe(gpsKey(historical))
    expect(await store.load({ ...target, clips: historical.clips }, request)).toEqual({ kind: 'same' })
    expect(await store.load({ ...historical, clips: target.clips }, request)).toEqual({ kind: 'same' })
    expect(await store.load({ ...target, gps: 'none' }, request)).toEqual({ kind: 'current' })
  })

  it.each([true, false])('blocks overlapping video chapters in the list and on reload (multi-clip source %s)', async multi => {
    const { db, source, current, target, store, choose } = await fixture()
    const old = await choose()
    const shared = structuredClone(source.payload.imported.clips[0])
    if (multi) {
      source.payload.imported.clips.unshift(target.clips[0])
      await saveProjectToFile(source.path, source.payload)
      await db.bests.record(source.path, source.payload, verify)
      target.clips = [shared]
    } else target.clips.push(shared)
    const list = db.bests.read(target.clips, db.read(), track.name)
    const record = list.records[0]
    expect(list.aliases).toEqual([])
    expect(list.overlapping).toEqual([record.source])
    const request = { source: record.source, project: record.project, layout: record.layout }
    expect(await store.load(target, request)).toEqual({ kind: 'same' })
    await saveProjectToFile(current.path, { ...current.payload, imported: { ...current.payload.imported, clips: target.clips },
      reference: { ...old.link, ...request } })
    const reopened = await loadProjectFromFile(current.path)
    expect(await store.load(referenceTarget(reopened), { ...request, link: reopened.reference })).toEqual({ kind: 'same' })
  })

  it('allows a different capture using the same filename and duration', async () => {
    const { db, source, target, request, store } = await fixture()
    const clip = structuredClone(source.payload.imported.clips[0])
    clip.video.recordedUtcMs! += 500000
    target.clips.push(clip)
    expect(db.bests.read(target.clips, db.read()).overlapping).toEqual([])
    expect((await store.load(target, request)).kind).toBe('ok')
  })

  it.each([{ durationMs: 19640 }, { recordedUtcMs: Date.UTC(2025, 0, 2) }, { recordedUtcMs: undefined },
    { fps: 50 }, { width: 1920 }, { codec: 'hevc' }])('checks actual source metadata despite saved UTC %j', async change => {
    const { target, store, choose, source } = await fixture()
    const selected = await choose()
    vi.mocked(probeVideo).mockResolvedValueOnce({ ...source.payload.imported.clips[0].video, ...change })
    expect(await store.load(target, selected)).toEqual({ kind: 'media' })
    vi.mocked(probeVideo).mockRejectedValueOnce(new Error('Unreadable video'))
    expect(await store.load(target, selected)).toEqual({ kind: 'media' })
    expect((await store.load(target, selected)).kind).toBe('ok')
  })

  it('detects replaced content even at identical size and metadata, then accepts the original', async () => {
    const { db, target, source, choose, store, restart } = await fixture()
    const selected = await choose()
    const video = source.payload.imported.clips[0].video.path
    writeFileSync(video, 'alter!')
    expect(await store.load(target, selected)).toEqual({ kind: 'media' })
    expect(await db.bests.record(source.path, source.payload, verify)).toBe(false)
    delete source.payload.imported.clips[0].video.recordedUtcMs
    expect(await db.bests.record(source.path, source.payload, verify)).toBe(false)
    const reopened = restart()
    expect(await reopened.load(target, selected)).toEqual({ kind: 'media' })
    writeFileSync(video, 'source')
    expect((await reopened.load(target, selected)).kind).toBe('ok')
  })

  it.each(['project', 'cache', 'video', 'PB'])('rejects a %s change while awaiting real lap alignment', async change => {
    const { file, row, source, target, makeStore, choose, store, unchanged } = await fixture()
    const picked = await choose()
    const { stamp } = success(await store.load(target, picked))
    const pending = makeStore([source.path], async (...args) => {
      const result = await align(...args)
      expect(result.kind).toBe('ok')
      if (change === 'project') {
        await saveProjectToFile(source.path, { ...source.payload, trimStartMs: 1 })
      } else if (change === 'cache') {
        appendFileSync(cache(source.path), ' ')
      } else if (change === 'video') {
        appendFileSync(source.payload.imported.clips[0].video.path, 'replacement')
      } else {
        const other = openTrackDatabase(file)
        try { expect(other.bests.edit(row, { action: 'date', date: '2025-01-03' })).toBe(true) }
        finally { other.close() }
      }
      return result
    })
    const loaded = await pending.load(target, picked)
    expect(await unchanged(stamp)).toBe(false)
    if (change === 'video') {
      expect(['changed', 'media']).toContain(loaded.kind)
      expect(await store.load(target, picked)).toEqual({ kind: 'media' })
    } else expect(loaded.kind).toBe('changed')
  })
})
