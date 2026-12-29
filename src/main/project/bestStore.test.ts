import { mkdtempSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { openTrackDatabase } from './trackDatabase'
import { openBestStore, sharesChapter } from './bestStore'
import { digest } from './snapshots'
import { byTime, dateOf, earlierBest, kartModels, previousSession, timingRecord } from '../../shared/project/bestHistory'
import { bestRecordSchema, NOTE_LIMIT, sessionNotes, type ResultRemoval } from '../../shared/project/bestHistory'
import { meanLap, sessionId, sessionList, type SessionFilter } from '../../shared/project/sessions'
import type { Track } from '../../shared/project/tracks'
import { trackOutline } from '../../shared/telemetry/trackRecognition'
import { verifiedBest } from '../../shared/telemetry/personalBest'
import { attachLog, selectSource } from '../../shared/telemetry/external'
import type { ProjectPayload } from '../../shared/types'

const verify = async (...args: Parameters<typeof verifiedBest>) => verifiedBest(...args)
function fixture(file = 'A.mp4', duration = 60000, direction = 1, recordedUtcMs?: number) {
  const point = (i: number) => ({ lat: .00072 * Math.sin(direction * i * Math.PI / 120),
    lon: .00072 * (Math.cos(i * Math.PI / 120) - 1) })
  const track: Track = { name: 'Loop', startFinish: point(0), startFinishRadiusM: 15,
    sectorTiming: { s1: point(80), s2: point(160) },
    outline: trackOutline(Array.from({ length: 241 }, (_, i) => point(i))) }
  const samples = Array.from({ length: 1201 }, (_, i) => ({ ...point(i), cts: i * duration / 240,
    speed2D: 9, speed3D: 9, altitude: 0 }))
  const payload: ProjectPayload = {
    imported: { clips: [{ startOffsetMs: 0, video: { path: join('private', file), fileName: file,
      durationMs: duration * 5, recordedUtcMs, fps: 25, width: 1280, height: 720, codec: 'h264',
      pixFmt: 'yuv420p', hasAudio: false, lrvPath: null } }],
      telemetry: { deviceName: 'camera', gpsStream: 'GPS5', samples, videoDurationMs: duration * 5,
        accel: [], gyro: [], gravity: [] } },
    widgets: [], startFinish: point(0), startFinishRadiusM: 15, crossingAdjustmentsMs: {}, ignoredCrossings: {},
    trimStartMs: 0, trimEndMs: duration * 5, defaultFontFamily: 'formula1'
  }
  return { payload, track, raw: JSON.stringify([track]), clips: payload.imported.clips }
}
function chapters(first?: number, second?: number) {
  const p = fixture('A.mp4', 60000, 1, first).payload
  p.imported.clips[0].video.durationMs = 150000
  p.imported.clips.push({ startOffsetMs: 150000, video: { ...p.imported.clips[0].video,
    fileName: 'B.mp4', path: join('private', 'B.mp4'), recordedUtcMs: second } })
  return p
}
const excludeAll = { '60000:120000': true, '120000:180000': true, '180000:240000': true }

function database() {
  const file = join(mkdtempSync(join(tmpdir(), 'ts-pb-')), 'tracks.sqlite')
  const db = openTrackDatabase(file)
  const a = fixture()
  db.replace(null, a.raw)
  return { db, a, file }
}

describe('local personal best history', () => {
  it('updates a recording on save and Save As, survives restart and never stores private paths or GPS', async () => {
    const { db, a, file } = database()
    const read = () => db.bests.read(a.clips, a.raw, a.track.name)
    await db.bests.record('source.gpo', a.payload, verify)
    const first = read().records[0]
    expect(dateOf(first)).toBeNull()
    expect(first).toMatchObject({ projectName: 'source.gpo', videos: ['A.mp4'], gps: 'GPS5',
      layout: read().layout, source: read().source, lap: { timeMs: 60000, lapNumber: 1 } })
    expect(JSON.stringify(first)).not.toMatch(/private|samples|lat"|lon"/)
    expect(db.bests.edit(first, { action: 'date', date: '2024-02-29' })).toBe(true)
    for (let i = 0; i < 2; i++) await db.bests.record('copy.gpo', a.payload, verify)
    const saved = read()
    expect(saved.records).toHaveLength(1)
    expect(saved.records[0]).toMatchObject({ projectName: 'copy.gpo', drivingDate: '2024-02-29' })
    db.close()
    const reopened = openTrackDatabase(file)
    expect(reopened.bests.read(a.clips, a.raw, a.track.name)).toEqual(saved)
    reopened.close()
  })

  it('migrates a legacy row on Save As, retains its manual date in both directions and retracts the entire recording', async () => {
    const { db, a, file } = database()
    const utc = Date.UTC(2025, 4, 1)
    const old = chapters(), enriched = chapters(utc, utc + 150000)
    const read = (p = enriched) => db.bests.read(p.imported.clips, a.raw)
    await db.bests.record('old.gpo', old, verify)
    const legacy = read(old).records[0]
    delete legacy.recording
    legacy.drivingDate = '2025-05-02'
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(legacy))
    raw.close()
    expect(read().source).toBe(legacy.source)
    expect(read().records).toEqual([legacy])
    expect(await db.bests.record('fresh.gpo', enriched, verify)).toBe(true)
    const [current] = read().records
    expect(current.source).not.toBe(legacy.source)
    expect(sessionId(current)).toBe(legacy.source)
    expect(current.cameraUtc).toBe(new Date(utc).toISOString())
    expect(read(old).source).toBe(current.source)
    expect(await db.bests.record('fresh.gpo', { ...old, excludedLaps: { '60000:120000': true } }, verify)).toBe(true)
    expect(read().records).toMatchObject([{ source: current.source, drivingDate: '2025-05-02',
      cameraUtc: current.cameraUtc, lap: { lapNumber: 2 } }])
    await db.bests.record('all.gpo', { ...enriched, excludedLaps: excludeAll }, verify)
    expect(read().records).toEqual([])
    db.close()
  })

  it.each([0, 1])('migrates a pre-index recording missing UTC on chapter %i', async missing => {
    const { db, a, file } = database()
    const utc = Date.UTC(2025, 4, 1)
    const p = chapters(utc, utc + 150000)
    const old = chapters(utc, utc + 150000)
    delete old.imported.clips[missing].video.recordedUtcMs
    await db.bests.record('legacy.gpo', old, verify)
    const row = db.bests.read(old.imported.clips, a.raw).records[0]
    delete row.recording
    row.drivingDate = '2025-05-05'
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(row))
    raw.close()
    expect(db.bests.read(p.imported.clips, a.raw).source).toBe(row.source)
    expect(await db.bests.record('new.gpo', p, verify)).toBe(true)
    expect(db.bests.read(p.imported.clips, a.raw).records).toMatchObject([{ drivingDate: row.drivingDate }])
    db.close()
  })

  it('reconciles duplicates from the old writer only when their manual dates agree', async () => {
    const { db, a, file } = database()
    const utc = Date.UTC(2025, 4, 1)
    const p = chapters(utc, utc + 150000)
    const read = () => db.bests.read(p.imported.clips, a.raw)
    await db.bests.record('fresh.gpo', p, verify)
    const current = read().records[0]
    const legacy = { ...current, source: current.recording!.family, project: digest('legacy'),
      projectName: 'legacy.gpo', cameraUtc: null, drivingDate: '2025-05-02' }
    delete current.recording
    delete legacy.recording
    current.drivingDate = '2025-05-03'
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(current))
    raw.prepare('INSERT INTO personal_bests VALUES(?,?,?)').run(legacy.source, legacy.project, JSON.stringify(legacy))
    raw.close()
    const initial = read()
    expect(initial.conflict).toBe(true)
    expect(await db.bests.record('legacy.gpo', { ...p, excludedLaps: excludeAll }, verify)).toBe(false)
    expect(read()).toEqual(initial)
    expect(db.bests.edit(current, { action: 'date', date: null })).toBe(true)
    expect(read().conflict).toBe(false)
    expect(read().aliases).toHaveLength(2)
    expect(await db.bests.record('legacy.gpo', p, verify)).toBe(true)
    expect(read().records).toMatchObject([{ source: current.source, drivingDate: legacy.drivingDate }])
    db.close()
  })

  it('compares every chapter and refuses to guess when a missing time could identify two recordings', async () => {
    const { db, a } = database()
    const utc = Date.UTC(2025, 4, 1)
    const partial = chapters(utc), first = chapters(utc, utc + 150000), other = chapters(utc, utc + 155000)
    const read = (p: ProjectPayload) => db.bests.read(p.imported.clips, a.raw)
    await db.bests.record('partial.gpo', partial, verify)
    db.bests.edit(read(first).records[0], { action: 'date', date: '2025-05-02' })
    await db.bests.record('first.gpo', first, verify)
    expect(read(first).records).toMatchObject([{ drivingDate: '2025-05-02' }])
    await db.bests.record('other.gpo', other, verify)
    const history = read(partial)
    expect(history.records).toHaveLength(2)
    expect(history.records.find(r => r.source === read(other).source)?.drivingDate).toBeNull()
    expect(history.conflict).toBe(true)
    expect(history.source).toBeNull()
    expect(await db.bests.record('first.gpo', { ...partial, excludedLaps: excludeAll }, verify)).toBe(false)
    expect(read(partial)).toEqual(history)
    expect(await db.bests.record('first.gpo', { ...first, excludedLaps: excludeAll }, verify)).toBe(true)
    expect(read(other).records).toMatchObject([{ projectName: 'other.gpo' }])
    db.close()
  })

  it('updates the same recording on a GPS source switch and retracts it without active GPS', async () => {
    const { db, a } = database()
    const read = () => db.bests.read(a.clips, a.raw, a.track.name).records
    const { imported } = a.payload
    const camera = imported.telemetry
    const save = (telemetry: typeof camera) => db.bests.record('A.gpo', { ...a.payload, imported: { ...imported, telemetry } }, verify)
    await save(camera)
    const [first] = read()
    const samples = fixture('A.mp4', 55000).payload.imported.telemetry.samples
    const sources = attachLog(camera, { fileName: join('private', 'day.vbo'), startUtcMs: 43200000, rows: samples.length, samples })
    const external = selectSource(camera, sources)
    await save(external)
    expect(read()).toMatchObject([{ gps: 'VBO', log: 'day.vbo', source: first.source, lap: { timeMs: 55000 } }])
    expect(dateOf(read()[0])).toBeNull()
    await save(selectSource(external, { ...sources, useLog: false }))
    expect(read()).toEqual([first])
    await save({ ...camera, gpsStream: 'none', samples: [] })
    expect(read()).toEqual([])
    db.close()
  })

  it('orders by lap time, compares only earlier known driving days, and falls back on exclusion and deletion', async () => {
    const { db, a } = database()
    const read = () => db.bests.read(a.clips, a.raw, a.track.name).records.sort(byTime)
    const b = fixture('B.mp4', 55000, 1, Date.UTC(2025, 3, 9, 23, 12))
    const c = fixture('C.mp4', 58000, 1, Date.UTC(2025, 3, 7))
    for (const f of [b, c, a]) await db.bests.record(f.clips[0].video.fileName + '.gpo', f.payload, verify)
    const [fast, previous, unknown] = read()
    expect(dateOf(fast)).toBe('2025-04-09')
    expect(earlierBest(read(), fast)).toEqual(previous)
    expect(earlierBest(read(), unknown)).toBeUndefined()
    expect(db.bests.edit(unknown, { action: 'date', date: '2025-04-08' })).toBe(true)
    expect(earlierBest(read(), fast)?.source).toBe(unknown.source)
    await db.bests.record('B.mp4.gpo', { ...b.payload, excludedLaps: { '55000:110000': true } }, verify)
    expect(read()[0].lap).toMatchObject({ lapNumber: 2, excluded: 1 })
    await db.bests.record('B.mp4.gpo', { ...b.payload, excludedLaps: {
      '55000:110000': true, '110000:165000': true, '165000:220000': true } }, verify)
    expect(read()[0]).toEqual(previous)
    expect(db.bests.edit(previous, { action: 'delete' })).toBe(true)
    expect(read().map(r => r.lap.timeMs)).toEqual([60000])
    db.close()
  })

  it('distinguishes reused camera filenames and selects the latest earlier session only when times are known', async () => {
    const { db, a } = database()
    for (const hour of [12, 11, 14, 9]) {
      const session = fixture('clip.mp4', 60000, 1, Date.UTC(2025, 4, 1, hour))
      await db.bests.record(hour + '.gpo', session.payload, verify)
    }
    const { records } = db.bests.read(a.clips, a.raw)
    expect(records).toHaveLength(4)
    const current = records.find(r => r.projectName === '12.gpo')!
    expect(earlierBest(records, current)?.projectName).toBe('11.gpo')
    expect(previousSession(records, current)?.projectName).toBe('11.gpo')
    const tomorrow = { ...current, drivingDate: '2025-05-02' }
    expect(previousSession(records, tomorrow)?.projectName).toBe('14.gpo')
    const dated = records.map(r => r.projectName === '11.gpo' ? { ...r, drivingDate: '2025-05-01' } : r)
    expect(previousSession(dated, current)).toBeUndefined()
    expect(previousSession(records, { ...current, drivingDate: '2025-05-01' })).toBeUndefined()
    const tied = records.map(r => r.projectName === '14.gpo' ? { ...r, cameraUtc: current.cameraUtc } : r)
    expect(previousSession(tied, current)).toBeUndefined()
    expect(previousSession(records.map(r => ({ ...r, drivingDate: '2025-05-01' })), tomorrow)).toBeUndefined()
    expect(previousSession(records.map(r => ({ ...r, cameraUtc: current.cameraUtc })), tomorrow)).toBeUndefined()
    expect(previousSession(records, { ...current, cameraUtc: null })).toBeUndefined()
    expect(earlierBest(records, { ...current, drivingDate: '2025-05-01' })).toBeUndefined()
    db.close()
  })

  it('preserves the legacy key and partitions venue, layout, order and timing independently', async () => {
    const { db, a } = database()
    const key = (t: Track) => {
      const raw = JSON.stringify([t])
      expect(db.replace(db.read(), raw)).toBe(true)
      return db.bests.read(a.clips, raw, t.name).layout
    }
    const original = key(a.track)
    expect(original).toBe(digest(JSON.stringify([0, 0, false, null, 15, a.track.outline])))
    const profile = { venue: 'Park', layout: 'A', pending: false }
    const track = { ...a.track, profile }
    const identity = key(track)
    expect(key({ ...track, name: 'Renamed' })).toEqual(identity)
    expect(key({ ...track, profile: { ...profile, pending: true } })).toBeNull()
    expect(new Set([original, identity, key({ ...track, profile: { ...profile, layout: 'B' } }),
      key({ ...track, profile: { ...profile, venue: 'Other' } }),
      key({ ...track, startFinish: { ...track.startFinish, interpolate: true } }),
      key({ ...fixture('Reverse.mp4', 60000, -1).track, profile })]).size).toBe(6)
    key(track)
    await db.bests.record('one.gpo', a.payload, verify)
    expect(db.bests.read(a.clips, db.read()).records[0]).toMatchObject({ profile, direction: 'counterclockwise', layout: identity })
    db.close()
  })

  it('separates reversed and reconfigured layouts even when the name is reused, retaining browsable history', async () => {
    const { db, a } = database()
    await db.bests.record('source.gpo', a.payload, verify)
    const original = db.bests.read(a.clips, a.raw, 'Loop')
    const b = fixture('B.mp4', 55000, -1)
    expect(db.replace(a.raw, b.raw)).toBe(true)
    await db.bests.record('reverse.gpo', b.payload, verify)
    const reversed = db.bests.read(b.clips, b.raw, 'Loop')
    expect(reversed.records).toHaveLength(2)
    expect(reversed.layout).not.toBe(original.layout)
    expect(reversed.records.find(r => r.layout === reversed.layout)?.lap.timeMs).toBe(55000)
    const radius = JSON.stringify([{ ...a.track, startFinishRadiusM: 12 }])
    db.replace(b.raw, radius)
    expect(db.bests.read(a.clips, radius, 'Loop').layout).not.toBe(original.layout)
    db.replace(radius, '[]')
    expect(db.bests.read(a.clips, '[]', 'Loop')).toMatchObject({ layout: null, records: reversed.records })
    db.close()
  })

  it('retracts stale results on a changed timing line, all-merged data, or replacement of the project', async () => {
    const { db, a } = database()
    const read = () => db.bests.read(a.clips, a.raw).records
    for (const project of [{ ...a.payload, startFinishRadiusM: 10 }, { ...a.payload, ignoredCrossings: { 1: true, 2: true } },
      { ...fixture('other.mp4').payload, startFinish: null }]) {
      await db.bests.record('same.gpo', a.payload, verify)
      expect(read()).toHaveLength(1)
      await db.bests.record('same.gpo', project, verify)
      expect(read()).toHaveLength(0)
    }
    db.close()
  })

  it.each(['same path', 'Save As with timestamps', 'replacement at same path', 'independent'])(
    'orders saves on two connections even if the later exclusion writes no row (%s)', async scenario => {
      const { db, a, file } = database()
      const second = openTrackDatabase(file)
      const later = scenario === 'same path' ? a.payload : scenario === 'Save As with timestamps'
        ? fixture('A.mp4', 60000, 1, Date.UTC(2025, 4, 1)).payload : fixture('other.mp4').payload
      const path = scenario === 'independent' || scenario === 'Save As with timestamps' ? 'B.gpo' : 'A.gpo'
      const accepted = await db.bests.record('A.gpo', a.payload, async (...args) => {
        expect(await second.bests.record(path, { ...later, excludedLaps: excludeAll }, verify)).toBe(true)
        expect(second.bests.read(a.clips, a.raw).records).toEqual([])
        return verify(...args)
      })
      expect(accepted).toBe(scenario === 'independent')
      expect(db.bests.read(a.clips, a.raw).records).toHaveLength(scenario === 'independent' ? 1 : 0)
      second.close()
      db.close()
    })

  it.each([true, false])('distinguishes concurrent takes only with enough timestamps (complete = %s)', async complete => {
    const { db, a, file } = database()
    const second = openTrackDatabase(file)
    const utc = Date.UTC(2025, 4, 1)
    const first = chapters(utc, utc + 150000)
    const later = chapters(utc, complete ? utc + 155000 : undefined)
    const accepted = await db.bests.record('first.gpo', first, async (...args) => {
      expect(await second.bests.record('later.gpo', { ...later, excludedLaps: excludeAll }, verify)).toBe(true)
      return verify(...args)
    })
    expect(accepted).toBe(complete)
    expect(db.bests.read(first.imported.clips, a.raw).records).toHaveLength(complete ? 1 : 0)
    second.close()
    db.close()
  })

  it('keeps a later restoration even when it matches the original row byte for byte', async () => {
    const { db, a, file } = database()
    const second = openTrackDatabase(file)
    await db.bests.record('A.gpo', a.payload, verify)
    const initial = db.bests.read(a.clips, a.raw)
    const slow = { ...a.payload, excludedLaps: { '60000:120000': true } }
    expect(await db.bests.record('A.gpo', slow, async (...args) => {
      expect(await second.bests.record('A.gpo', a.payload, verify)).toBe(true)
      expect(second.bests.read(a.clips, a.raw)).toEqual(initial)
      const result = await verify(...args)
      expect(result?.lap.lapNumber).toBe(2)
      return result
    })).toBe(false)
    expect(db.bests.read(a.clips, a.raw)).toEqual(initial)
    second.close()
    db.close()
  })

  it('rejects stale edits, a concurrent delete or a track change during verification on a second connection', async () => {
    const { db, a, file } = database()
    const second = openTrackDatabase(file)
    const read = () => db.bests.read(a.clips, a.raw).records
    await db.bests.record('A.gpo', a.payload, verify)
    const first = read()[0]
    expect(second.bests.edit(first, { action: 'date', date: '2024-10-05' })).toBe(true)
    expect(db.bests.edit(first, { action: 'delete' })).toBe(false)
    expect(await db.bests.record('A.gpo', a.payload, async (...args) => {
      expect(second.bests.edit(read()[0], { action: 'delete' })).toBe(true)
      return verify(...args)
    })).toBe(false)
    expect(read()).toHaveLength(0)
    expect(await db.bests.record('A.gpo', a.payload, async (...args) => {
      second.replace(a.raw, '[]')
      return verify(...args)
    })).toBe(false)
    expect(read).toThrow()
    expect(second.bests.read(a.clips, '[]').records).toHaveLength(0)
    second.close()
    db.close()
  })

  it('preserves the previous row on invalid edits, computation errors and malformed stored data', async () => {
    const { db, a, file } = database()
    await db.bests.record('A.gpo', a.payload, verify)
    const read = () => db.bests.read(a.clips, a.raw).records[0]
    const first = read()
    expect(() => db.bests.edit(first, { action: 'date', date: '2025-02-29' })).toThrow()
    await expect(db.bests.record('A.gpo', a.payload, async () => { throw new Error('worker') })).rejects.toThrow('worker')
    expect(read()).toEqual(first)
    const second = new DatabaseSync(file)
    second.exec("UPDATE personal_bests SET data='broken'")
    expect(read).toThrow()
    await expect(db.bests.record('A.gpo', a.payload, verify)).rejects.toThrow()
    expect(second.prepare('SELECT data FROM personal_bests').get()?.data).toBe('broken')
    second.close()
    db.close()
  })
})

// These fixtures vary clip identity independently of a fixed timing trace.
function gpsOff(p: ProjectPayload): ProjectPayload {
  return { ...p, imported: { ...p.imported, telemetry: { ...p.imported.telemetry, gpsStream: 'none', samples: [] } } }
}

function chapter(p: ProjectPayload, index: number) {
  const copy = structuredClone(p)
  copy.imported.clips = [{ ...copy.imported.clips[index], startOffsetMs: 0 }]
  return copy
}

describe('optional kart model', () => {
  const utc = Date.UTC(2025, 4, 1)

  it('edits an old session without changing its date, identity, telemetry or laps, then clears it to unknown', async () => {
    const { db, a, file } = database()
    const read = () => db.bests.read(a.clips, a.raw).records[0]
    await db.bests.record('old.gpo', a.payload, verify)
    const legacy = read()
    delete legacy.recording
    delete legacy.laps
    legacy.drivingDate = '2025-05-01'
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(legacy))
    raw.close()
    expect(read()).not.toHaveProperty('kartModel')
    expect(db.bests.edit(legacy, { action: 'kart', model: '  竞速   200cc  ' })).toBe(true)
    expect(read()).toEqual({ ...legacy, kartModel: '竞速 200cc' })
    for (const model of ['', '  ', 'Unknown', '不知道型号', 'a\nb', 'a'.repeat(65)]) {
      expect(() => db.bests.edit(read(), { action: 'kart', model })).toThrow()
      expect(read().kartModel).toBe('竞速 200cc')
    }
    const enriched = fixture('A.mp4', 60000, 1, utc)
    expect(await db.bests.record('new.gpo', enriched.payload, verify)).toBe(true)
    expect(await db.bests.record('copy.gpo', a.payload, verify)).toBe(true)
    const migrated = read()
    expect(migrated.source).not.toBe(legacy.source)
    expect(migrated).toMatchObject({ sessionId: legacy.source, kartModel: '竞速 200cc', lap: legacy.lap,
      drivingDate: legacy.drivingDate, gpsKey: legacy.gpsKey, projectName: 'copy.gpo' })
    expect(db.bests.edit(legacy, { action: 'kart', model: 'stale' })).toBe(false)
    db.close()
    const other = openTrackDatabase(file)
    expect(other.bests.read(a.clips, a.raw).records).toEqual([migrated])
    expect(other.bests.edit(migrated, { action: 'kart', model: null })).toBe(true)
    expect(other.bests.lookup(migrated.source)).toEqual(timingRecord(migrated))
    expect(await other.bests.record('copy.gpo', enriched.payload, verify)).toBe(true)
    expect(other.bests.lookup(migrated.source)).toEqual(timingRecord(migrated))
    other.close()
  })

  it('keeps PB and previous sessions independent of labels and narrows only an explicit history filter', async () => {
    const { db, a } = database()
    for (const [i, name] of ['unknown', 'a', 'b'].entries()) {
      const p = fixture(name + '.mp4', 59000 + i * 1000, 1, utc + i * 86400000)
      await db.bests.record(name + '.gpo', p.payload, verify)
      const h = db.bests.read(p.clips, a.raw)
      if (i) expect(db.bests.edit(h.records.find(r => r.source === h.source)!, { action: 'kart', model: name })).toBe(true)
    }
    const { records, layout } = db.bests.read(a.clips, a.raw, 'Loop')
    const [unknown, first, second] = records.sort(byTime)
    const otherLayout = { ...unknown, layout: digest('reverse'), kartModel: 'a' }
    const list = (filter: Partial<SessionFilter> = {}) => sessionList([...records, otherLayout],
      { layout: layout!, order: 'fastest', day: '', query: '', baseline: '', ...filter })
    expect(list()).toMatchObject({ total: 3, base: unknown, rows: [unknown, first, second] })
    expect(kartModels(records)).toEqual(['a', 'b'])
    expect(list({ kartModel: null }).rows).toEqual([unknown])
    expect(list({ kartModel: 'a', baseline: unknown.source })).toMatchObject({ total: 3, rows: [first], base: first })
    expect(list({ kartModel: 'b', day: '2025-05-02' }).rows).toHaveLength(0)
    expect(list({ kartModel: 'a', query: 'a.mp4' }).base).toEqual(first)
    expect(list({ baseline: second.source }).base).toEqual(second)
    expect(earlierBest(records, second)).toEqual(first)
    expect(previousSession(records, first)).toEqual(unknown)
    expect(previousSession(records, second)).toEqual(first)
    expect(list().base).toEqual(unknown)
    db.close()
  })

  it.each([true, false])('carries verified chapter labels without guessing or blocking a merge (conflict %s)', async conflict => {
    const { db, a } = database()
    const full = chapters(utc, utc + 150000)
    const read = () => db.bests.read(full.imported.clips, a.raw, 'Loop')
    for (const i of [0, 1]) {
      await db.bests.record(i + '.gpo', chapter(full, i), verify)
      const row = read().records.find(r => r.projectName === i + '.gpo')!
      if (!i || conflict) expect(db.bests.edit(row, { action: 'kart', model: i ? 'B' : 'A' })).toBe(true)
    }
    expect(read().coverage).toBe('extends')
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    expect(await db.bests.record('copy.gpo', full, verify)).toBe(true)
    const { records, held } = read()
    expect(records).toHaveLength(1)
    expect(held).toEqual([])
    const [row] = records
    expect(row.laps).toHaveLength(3)
    expect(row.kartModel).toBe(conflict ? undefined : 'A')
    expect(row.kartCandidates).toEqual(conflict ? ['A', 'B'] : undefined)
    expect(kartModels(records)).toEqual(conflict ? ['A', 'B'] : ['A'])
    expect(db.bests.edit(row, { action: 'kart', model: conflict ? 'B' : null })).toBe(true)
    expect(read().records[0]).not.toHaveProperty('kartCandidates')
    expect(read().records[0].kartModel).toBe(conflict ? 'B' : undefined)
    db.close()
  })

  it('retains the latest concurrent model on Save As, rejects stale edits and still applies exclusions', async () => {
    const { db, a, file } = database()
    const second = openTrackDatabase(file)
    const read = () => db.bests.read(a.clips, a.raw).records[0]
    await db.bests.record('first.gpo', a.payload, verify)
    const old = read()
    expect(await db.bests.record('copy.gpo', a.payload, async (...args) => {
      expect(second.bests.edit(old, { action: 'kart', model: 'new' })).toBe(true)
      expect(db.bests.edit(old, { action: 'kart', model: 'stale' })).toBe(false)
      expect(db.bests.edit(old, { action: 'date', date: '2025-05-01' })).toBe(false)
      return verify(...args)
    })).toBe(true)
    const saved = read()
    expect(saved).toMatchObject({ kartModel: 'new', projectName: 'copy.gpo', drivingDate: null })
    expect(second.bests.edit(saved, { action: 'date', date: '2025-05-02' })).toBe(true)
    expect(db.bests.edit(saved, { action: 'kart', model: null })).toBe(false)
    expect(read()).toMatchObject({ drivingDate: '2025-05-02', kartModel: 'new' })
    expect(await db.bests.record('copy.gpo', { ...a.payload, excludedLaps: excludeAll }, async (...args) => {
      expect(second.bests.edit(read(), { action: 'kart', model: 'B' })).toBe(true)
      return verify(...args)
    })).toBe(true)
    expect(read()).toBeUndefined()
    expect(second.bests.edit(saved, { action: 'kart', model: 'late' })).toBe(false)
    second.close()
    db.close()
  })

  it('never transfers labels to unrelated recordings that reuse a project or camera path', async () => {
    const { db, a } = database()
    const first = fixture('shared.mp4', 60000, 1, utc), other = fixture('shared.mp4', 60000, 1, utc + 3600000)
    await db.bests.record('first.gpo', first.payload, verify)
    const read = () => db.bests.read(first.clips, a.raw).records
    expect(db.bests.edit(read()[0], { action: 'kart', model: 'A' })).toBe(true)
    await db.bests.record('other.gpo', other.payload, verify)
    expect(read().find(r => r.projectName === 'other.gpo')?.kartModel).toBeUndefined()
    expect(kartModels(read())).toEqual(['A'])
    expect(await db.bests.record('first.gpo', a.payload, verify)).toBe(true)
    expect(read()).toHaveLength(2)
    expect(kartModels(read())).toEqual([])
    db.close()
  })
})

describe('local session notes', () => {
  const utc = Date.UTC(2025, 4, 1)

  it('upgrades a legacy row, keeps newlines and preserves the ID, manual date and model through Save As and restart', async () => {
    const { db, a, file } = database()
    const read = () => db.bests.read(a.clips, a.raw).records[0]
    await db.bests.record('old.gpo', a.payload, verify)
    const legacy = read()
    delete legacy.recording
    delete legacy.laps
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(legacy))
    raw.close()
    expect(sessionNotes(read())).toEqual([])
    expect(db.bests.edit(legacy, { action: 'note', note: '  湿地 🌧️\r\nT3\t晚刹  ' })).toBe(true)
    const note = '湿地 🌧️\nT3\t晚刹'
    expect(read()).toEqual({ ...legacy, note })
    for (const invalid of ['', '\n  ', 'a\0b', 'a\ud800', 'a'.repeat(NOTE_LIMIT + 1)]) {
      expect(() => db.bests.edit(read(), { action: 'note', note: invalid })).toThrow()
      expect(read().note).toBe(note)
    }
    expect(db.bests.edit(read(), { action: 'kart', model: 'A' })).toBe(true)
    expect(db.bests.edit(read(), { action: 'date', date: '2025-05-03' })).toBe(true)
    expect(db.bests.edit(legacy, { action: 'note', note: null })).toBe(false)
    const enriched = fixture('A.mp4', 60000, 1, utc)
    expect(await db.bests.record('new.gpo', enriched.payload, verify)).toBe(true)
    expect(await db.bests.record('copy.gpo', a.payload, verify)).toBe(true)
    const row = read()
    expect(row.source).not.toBe(legacy.source)
    expect(row).toMatchObject({ sessionId: legacy.source, projectName: 'copy.gpo', drivingDate: '2025-05-03',
      note, kartModel: 'A', lap: legacy.lap, gpsKey: legacy.gpsKey })
    db.close()
    const other = openTrackDatabase(file)
    expect(other.bests.read(a.clips, a.raw).records).toEqual([row])
    expect(other.bests.edit(row, { action: 'note', note: null })).toBe(true)
    expect(await other.bests.record('copy.gpo', enriched.payload, verify)).toBe(true)
    expect(other.bests.lookup(row.source)).toEqual({ ...timingRecord(row), kartModel: 'A' })
    other.close()
  })

  it.each([true, false])('merges verified chapters in recording order without truncating or duplicating notes (distinct %s)', async distinct => {
    const { db, a } = database()
    const full = chapters(utc, utc + 150000)
    const read = () => db.bests.read(full.imported.clips, a.raw, 'Loop')
    const first = '甲'.repeat(NOTE_LIMIT), second = distinct ? '乙'.repeat(NOTE_LIMIT) : first
    for (const i of [1, 0]) {
      await db.bests.record(i + '.gpo', chapter(full, i), verify)
      const row = read().records.find(r => r.projectName === i + '.gpo')!
      expect(db.bests.edit(row, { action: 'note', note: i ? second : first })).toBe(true)
    }
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    expect(await db.bests.record('again.gpo', full, verify)).toBe(true)
    const { records, held, layout } = read()
    expect(records).toHaveLength(1)
    const [row] = records
    expect(held).toEqual([])
    expect(row.note).toBe(distinct ? undefined : first)
    expect(row.noteCandidates).toEqual(distinct ? [first, second] : undefined)
    const other = { ...timingRecord(row), source: digest('other') }
    const list = (query: string) => sessionList([row, other, { ...row, layout: digest('other layout') }],
      { layout: layout!, order: 'fastest', query, day: '', baseline: '' })
    expect(list(second.slice(0, 3)).rows).toEqual([row])
    expect(list('').rows).toHaveLength(2)
    expect(db.bests.edit(row, { action: 'note', note: distinct ? '合并 ABC' : null })).toBe(true)
    expect(await db.bests.record('again.gpo', full, verify)).toBe(true)
    const resolved = read().records[0]
    expect(resolved).not.toHaveProperty('noteCandidates')
    expect(sessionNotes(resolved)).toEqual(distinct ? ['合并 ABC'] : [])
    expect(timingRecord(resolved)).toEqual(timingRecord(row))
    db.close()
  })

  it('preserves each distinct legacy alias note and lets the user clear all of them explicitly', async () => {
    const { db, a, file } = database()
    const p = chapters(utc, utc + 150000)
    const read = () => db.bests.read(p.imported.clips, a.raw)
    await db.bests.record('current.gpo', p, verify)
    const [current] = read().records
    expect(db.bests.edit(current, { action: 'note', note: 'new' })).toBe(true)
    const legacy = { ...current, source: current.recording!.family, project: digest('old'),
      projectName: 'old.gpo', cameraUtc: null, note: 'old' }
    delete legacy.recording
    const raw = new DatabaseSync(file)
    raw.prepare('INSERT INTO personal_bests VALUES(?,?,?)').run(legacy.source, legacy.project, JSON.stringify(legacy))
    raw.close()
    expect(read().aliases).toHaveLength(2)
    const withoutLaps = { ...p, excludedLaps: excludeAll }
    const cancel = async (summary: ResultRemoval) => {
      expect(summary).toEqual({ results: 2, notes: 2, chapterNotes: 0 })
      return false
    }
    expect(await db.bests.record('copy.gpo', withoutLaps, verify, undefined, cancel)).toBe(false)
    expect(read().records.flatMap(sessionNotes).sort()).toEqual(['new', 'old'])
    expect(await db.bests.record('copy.gpo', p, verify)).toBe(true)
    expect(read().records).toHaveLength(1)
    const [row] = read().records
    expect([...sessionNotes(row)].sort()).toEqual(['new', 'old'])
    expect(read().records[0].noteCandidates).toHaveLength(2)
    expect(await db.bests.record('copy.gpo', withoutLaps, verify, undefined, async summary => {
      expect(summary).toEqual({ results: 1, notes: 2, chapterNotes: 0 })
      return false
    })).toBe(false)
    expect(read().records).toEqual([row])
    expect(db.bests.edit(read().records[0], { action: 'note', note: null })).toBe(true)
    expect(sessionNotes(read().records[0])).toEqual([])
    db.close()
  })

  it.each([1, 2])('requires consent for %i annotated chapters when excluding a full session', async count => {
    const { db, a } = database()
    const full = chapters(utc, utc + 150000)
    const read = () => db.bests.read(full.imported.clips, a.raw, 'Loop')
    for (let i = 0; i < count; i++) {
      const path = i + '.gpo'
      expect(await db.bests.record(path, chapter(full, i), verify)).toBe(true)
      const row = read().records.find(r => r.projectName === path)!
      expect(db.bests.edit(row, { action: 'note', note: 'chapter ' + i })).toBe(true)
    }
    const original = read()
    expect(original.coverage).toBe('extends')
    expect(original.removal).toEqual({ results: count, notes: count, chapterNotes: count })
    const excluded = { ...full, excludedLaps: excludeAll }
    expect(await db.bests.record('full.gpo', excluded, verify)).toBe(false)
    expect(read()).toEqual(original)
    for (const confirm of [false, true]) {
      const prompts: ResultRemoval[] = []
      // Reusing a chapter's path must not count the same row twice.
      expect(await db.bests.record('0.gpo', excluded, verify, undefined, async summary => {
        prompts.push(summary)
        return confirm
      })).toBe(confirm)
      expect(prompts).toEqual([original.removal])
      expect(read().records).toEqual(confirm ? [] : original.records)
    }
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    expect(read().records).toHaveLength(1)
    expect(read().records.flatMap(sessionNotes)).toEqual([])
    db.close()
  })

  it.each(['add', 'replace'])('rejects stale consent if another connection can %s a note during confirmation', async action => {
    const { db, a, file } = database()
    const other = openTrackDatabase(file)
    const full = chapters(utc, utc + 150000)
    const read = () => db.bests.read(full.imported.clips, a.raw, 'Loop').records
    for (const i of [0, 1]) await db.bests.record(i + '.gpo', chapter(full, i), verify)
    expect(db.bests.edit(read()[0], { action: 'note', note: 'initial' })).toBe(true)
    const initial = read()
    const index = action === 'add' ? 1 : 0
    expect(await db.bests.record('full.gpo', { ...full, excludedLaps: excludeAll }, verify, undefined, async summary => {
      expect(summary).toEqual({ results: 2, notes: 1, chapterNotes: 1 })
      expect(other.bests.edit(initial[index], { action: 'note', note: 'concurrent' })).toBe(true)
      return true
    })).toBe(false)
    expect(read()).toEqual(initial.map((row, i) => i === index ? { ...row, note: 'concurrent' } : row))
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    expect(read().flatMap(sessionNotes).sort()).toEqual(action === 'add' ? ['concurrent', 'initial'] : ['concurrent'])
    other.close()
    db.close()
  })

  it.each([false, true])('checks the original note after a locked library recovers (other window edited %s)', async changed => {
    const { db, a, file } = database()
    const reader = new DatabaseSync(file)
    const lock = new DatabaseSync(file)
    try {
      // Fail immediately on a real exclusive lock without waiting for the desktop timeout.
      reader.exec('PRAGMA busy_timeout = 0')
      const library = reader.prepare('SELECT data FROM library WHERE id=1')
      const tab = openBestStore(reader, () => library.get()!.data as string)
      const read = () => tab.read(a.clips, a.raw).records[0]
      await db.bests.record('drive.gpo', a.payload, verify)
      expect(tab.edit(read(), { action: 'note', note: 'original' })).toBe(true)
      const opened = read()
      lock.exec('BEGIN EXCLUSIVE')
      try { expect(read).toThrow(/locked/i) } finally { lock.exec('ROLLBACK') }
      if (changed) expect(db.bests.edit(opened, { action: 'note', note: 'other window' })).toBe(true)
      expect(read().note).toBe(changed ? 'other window' : 'original')
      expect(tab.edit(opened, { action: 'note', note: 'draft' })).toBe(!changed)
      expect(read()).toEqual({ ...opened, note: changed ? 'other window' : 'draft' })
    } finally { lock.close(); reader.close(); db.close() }
  })

  it('keeps concurrent note edits and clears during verification, rejects stale changes and honors all-lap exclusion', async () => {
    const { db, a, file } = database()
    const second = openTrackDatabase(file)
    const read = () => db.bests.read(a.clips, a.raw).records[0]
    await db.bests.record('first.gpo', a.payload, verify)
    const old = read()
    expect(await db.bests.record('copy.gpo', a.payload, async (...args) => {
      expect(second.bests.edit(old, { action: 'note', note: 'latest' })).toBe(true)
      expect(db.bests.edit(old, { action: 'note', note: 'stale' })).toBe(false)
      expect(db.bests.edit(old, { action: 'delete' })).toBe(false)
      return verify(...args)
    })).toBe(true)
    const saved = read()
    expect(saved).toMatchObject({ note: 'latest', projectName: 'copy.gpo' })
    expect(await db.bests.record('another.gpo', a.payload, async (...args) => {
      expect(second.bests.edit(saved, { action: 'note', note: null })).toBe(true)
      return verify(...args)
    })).toBe(true)
    expect(read()).not.toHaveProperty('note')
    expect(db.bests.edit(saved, { action: 'note', note: 'stale' })).toBe(false)
    expect(await db.bests.record('another.gpo', { ...a.payload, excludedLaps: excludeAll }, async (...args) => {
      expect(second.bests.edit(read(), { action: 'note', note: 'withdrawn' })).toBe(true)
      return verify(...args)
    })).toBe(false)
    expect(read().note).toBe('withdrawn')
    expect(await db.bests.record('another.gpo', { ...a.payload, excludedLaps: excludeAll }, verify, undefined, async summary => {
      expect(summary).toEqual({ results: 1, notes: 1, chapterNotes: 0 })
      return true
    })).toBe(true)
    expect(read()).toBeUndefined()
    expect(second.bests.edit(old, { action: 'note', note: 'late' })).toBe(false)
    expect(await db.bests.record('another.gpo', a.payload, verify)).toBe(true)
    expect(read()).not.toHaveProperty('note')
    second.close()
    db.close()
  })

  it('does not transfer notes to another take or another recording saved to the same project', async () => {
    const { db, a } = database()
    const first = fixture('shared.mp4', 60000, 1, utc), other = fixture('shared.mp4', 60000, 1, utc + 3600000)
    const read = () => db.bests.read(first.clips, a.raw).records
    await db.bests.record('first.gpo', first.payload, verify)
    expect(db.bests.edit(read()[0], { action: 'note', note: 'morning' })).toBe(true)
    expect(await db.bests.record('other.gpo', other.payload, verify)).toBe(true)
    expect(read().find(r => r.projectName === 'other.gpo')?.note).toBeUndefined()
    expect(read().flatMap(sessionNotes)).toEqual(['morning'])
    expect(await db.bests.record('first.gpo', a.payload, verify)).toBe(false)
    expect(read().flatMap(sessionNotes)).toEqual(['morning'])
    expect(await db.bests.record('first.gpo', a.payload, verify, undefined, async summary => {
      expect(summary).toEqual({ results: 1, notes: 1, chapterNotes: 0 })
      return true
    })).toBe(true)
    expect(read().flatMap(sessionNotes)).toEqual([])
    db.close()
  })
})

describe('multi-session history', () => {
  const utc = Date.UTC(2025, 4, 1)
  it('lists eligible actual laps in track order, updates exclusions and upgrades a best-only record on save', async () => {
    const { db, a, file } = database()
    const read = () => db.bests.read(a.clips, a.raw).records[0]
    await db.bests.record('original.gpo', a.payload, verify)
    const initial = read()
    expect(initial.laps?.map(l => l.lapNumber)).toEqual([1, 2, 3])
    expect(meanLap(initial)).toBe(60000)
    const [one, two] = initial.laps!
    for (const laps of [[], [two], [one, one], [two, one], [one, { ...two, timeMs: 59000 }],
      [one, { ...two, startMs: two.startMs - 1 }]]) {
      expect(bestRecordSchema.safeParse({ ...initial, laps }).success).toBe(false)
    }
    delete initial.laps
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(initial))
    raw.close()
    expect(meanLap(read())).toBeNull()
    expect(db.bests.edit(read(), { action: 'date', date: '2025-04-02' })).toBe(true)
    await db.bests.record('restored.gpo', { ...a.payload, excludedLaps: { '60000:120000': true } }, verify)
    expect(read()).toMatchObject({ drivingDate: '2025-04-02', lap: { lapNumber: 2 },
      laps: [{ lapNumber: 2, startMs: 120000 }, { lapNumber: 3, startMs: 180000 }] })
    await db.bests.record('restored.gpo', a.payload, verify)
    expect(read().laps).toHaveLength(3)
    db.close()
  })

  it.each([0, 1])('replaces a saved chapter %i with the verified full recording and protects it on reopen', async index => {
    const { db, a, file } = database()
    const full = chapters(utc, utc + 150000), part = chapter(chapters(), index)
    const read = () => db.bests.read(full.imported.clips, a.raw, a.track.name)
    expect(await db.bests.record('chapter.gpo', part, verify)).toBe(true)
    expect(read().coverage).toBe('extends')
    const originalId = sessionId(read().records[0])
    expect(db.bests.edit(read().records[0], { action: 'date', date: '2025-05-04' })).toBe(true)
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    const history = read()
    expect(sessionId(history.records[0])).toBe(originalId)
    expect(sessionList(history.records, { layout: history.layout!, order: 'newest', day: '', query: originalId,
      baseline: originalId }).selected?.source).toBe(history.source)
    expect(history.records).toMatchObject([{ drivingDate: '2025-05-04', cameraUtc: new Date(utc).toISOString(),
      projectName: 'full.gpo', videos: ['A.mp4', 'B.mp4'] }])
    db.close()
    const reopened = openTrackDatabase(file)
    const short = reopened.bests.read(part.imported.clips, a.raw, a.track.name)
    expect(short).toMatchObject({ aliases: [], held: [], coverage: 'overlap', overlapping: [history.source] })
    expect(await reopened.bests.record('short.gpo', part, verify)).toBe(false)
    expect(await reopened.bests.record('short.gpo', { ...part, excludedLaps: excludeAll }, verify)).toBe(true)
    expect(reopened.bests.read(full.imported.clips, a.raw, a.track.name)).toEqual(history)
    expect(await reopened.bests.record('full-copy.gpo', { ...full, excludedLaps: excludeAll }, verify)).toBe(true)
    expect(reopened.bests.read(full.imported.clips, a.raw).records).toEqual([])
    reopened.close()
  })

  it.each(['unknown', 'enriched', 'missing', 'known'])('checks sampled video before replacing or retiring a result with %s UTC', async mode => {
    const { db, a, file } = database()
    const part = chapter(chapters(mode === 'known' || mode === 'missing' ? utc : undefined), 0)
    const path = join(dirname(file), 'take.mp4')
    part.imported.clips[0].video.path = path
    writeFileSync(path, 'original')
    const read = () => db.bests.read(part.imported.clips, a.raw, 'Loop')
    expect(await db.bests.record('old.gpo', part, verify)).toBe(true)
    expect(db.bests.edit(read().records[0], { action: 'date', date: '2025-05-09' })).toBe(true)
    part.imported.clips[0].video.recordedUtcMs = mode === 'known' || mode === 'enriched' ? utc : undefined
    const original = read()
    expect(original.records[0].recording!.chapters![0].sample).toBeTruthy()
    writeFileSync(path, 'replaced')
    for (const attempt of [part, { ...part, ignoredCrossings: { 1: true, 2: true } },
      { ...part, excludedLaps: excludeAll }, gpsOff(part)]) {
      expect(await db.bests.record('copy.gpo', attempt, verify)).toBe(false)
      expect(read()).toEqual(original)
    }
    unlinkSync(path)
    expect(await db.bests.record('old.gpo', part, verify)).toBe(false)
    expect(await db.bests.record('old.gpo', gpsOff(part), verify)).toBe(false)
    expect(read()).toEqual(original)
    writeFileSync(path, 'original')
    expect(await db.bests.record('copy.gpo', part, verify)).toBe(true)
    expect(read().records[0].drivingDate).toBe('2025-05-09')
    expect(sessionId(read().records[0])).toBe(sessionId(original.records[0]))
    expect(await db.bests.record('copy.gpo', gpsOff(part), verify)).toBe(true)
    expect(read().records).toEqual([])
    db.close()
  })

  it('checks every exact alias before consolidating or deleting older records', async () => {
    const { db, a, file } = database()
    const p = chapters(utc, utc + 150000)
    const path = join(dirname(file), 'B.mp4')
    p.imported.clips[1].video.path = path
    writeFileSync(path, 'sample')
    const read = () => db.bests.read(p.imported.clips, a.raw)
    await db.bests.record('full.gpo', p, verify)
    const alias = read().records[0]
    alias.source = alias.recording!.family
    alias.project = digest('old')
    alias.recording!.times = [null, null]
    alias.cameraUtc = null
    alias.recording!.chapters![1].sample = digest('different')
    const raw = new DatabaseSync(file)
    raw.prepare('INSERT INTO personal_bests VALUES(?,?,?)').run(alias.source, alias.project, JSON.stringify(alias))
    raw.close()
    const original = read()
    expect(original.aliases).toHaveLength(2)
    expect(await db.bests.record('full.gpo', p, verify)).toBe(false)
    expect(await db.bests.record('full.gpo', gpsOff(p), verify)).toBe(false)
    expect(read()).toEqual(original)
    db.close()
  })

  it.each([true, false])('checks the common chapter when overwriting a project with a longer sequence (%s)', async extend => {
    const { db, a, file } = database()
    const full = chapters(utc, utc + 150000), path = join(dirname(file), 'B.mp4')
    full.imported.clips[1].video.path = path
    const part = chapter(full, 1)
    part.imported.clips[0].video.recordedUtcMs = undefined
    const read = () => db.bests.read(full.imported.clips, a.raw)
    writeFileSync(path, 'original')
    expect(await db.bests.record('same.gpo', extend ? part : full, verify)).toBe(true)
    const original = read()
    writeFileSync(path, 'replaced')
    const next = extend ? full : part
    expect(await db.bests.record('same.gpo', gpsOff(next), verify)).toBe(false)
    expect(await db.bests.record('same.gpo', next, verify)).toBe(false)
    expect(read()).toEqual(original)
    writeFileSync(path, 'original')
    expect(await db.bests.record('same.gpo', next, verify)).toBe(true)
    db.close()
  })

  it('keeps distinct takes in old summaries with ordered hashes but no individual chapter hashes', async () => {
    const { db, a, file } = database()
    const first = chapters(utc, utc + 150000), other = chapters(utc, utc + 155000)
    const read = () => db.bests.read(first.imported.clips, a.raw, 'Loop')
    await db.bests.record('original.gpo', first, verify)
    const old = read().records[0]
    delete old.recording!.chapters
    delete old.laps
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(old))
    raw.close()
    expect(await db.bests.record('different.gpo', other, verify)).toBe(true)
    const history = read()
    expect(history.records).toHaveLength(2)
    expect(history.held).toEqual([])
    // The first clip is still shared, so neither is safe as the other's reference.
    expect(history.overlapping).toHaveLength(2)
    db.close()
  })

  it('retires an earlier chapter if all laps in a verified full session are excluded, never for a different timing line', async () => {
    const { db, a } = database()
    const full = { ...chapters(), excludedLaps: excludeAll }
    const read = () => db.bests.read(full.imported.clips, a.raw).records
    await db.bests.record('chapter.gpo', chapter(chapters(), 1), verify)
    await db.bests.record('full.gpo', { ...full, startFinishRadiusM: 12 }, verify)
    expect(read()).toHaveLength(1)
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    expect(read()).toEqual([])
    db.close()
  })

  it('recomputes a project overwritten with a subset without retaining a stale complete result', async () => {
    const { db, a } = database()
    const full = chapters(), part = chapter(full, 1)
    await db.bests.record('same.gpo', full, verify)
    expect(await db.bests.record('same.gpo', { ...part, excludedLaps: { '60000:120000': true } }, verify)).toBe(true)
    expect(db.bests.read(a.clips, a.raw).records).toMatchObject([{ videos: ['B.mp4'], lap: { lapNumber: 2 } }])
    db.close()
  })

  it('flags sibling GoPro chapters with no common paths but does not merge unrelated recordings or directories', async () => {
    const { db, a } = database()
    const first = fixture('GH010123.MP4'), sibling = fixture('GH020123.MP4')
    const other = fixture('GH020124.MP4'), elsewhere = fixture('GH020123.MP4')
    elsewhere.clips[0].video.path = join('other', 'GH020123.MP4')
    await db.bests.record('first.gpo', first.payload, verify)
    const history = db.bests.read(sibling.clips, a.raw, a.track.name)
    expect(history.coverage).toBe('overlap')
    expect(history.overlapping).toEqual([history.records[0].source])
    expect(await db.bests.record('second.gpo', sibling.payload, verify)).toBe(false)
    expect(await db.bests.record('other.gpo', other.payload, verify)).toBe(true)
    expect(await db.bests.record('elsewhere.gpo', elsewhere.payload, verify)).toBe(true)
    expect(db.bests.read(first.clips, a.raw).records).toHaveLength(3)
    db.close()
  })

  it('recognizes a GoPro sibling saved before directory groups were added using the existing chapter hashes', async () => {
    const { db, a, file } = database()
    const first = fixture('GH010123.MP4'), next = fixture('GH020123.MP4')
    await db.bests.record('first.gpo', first.payload, verify)
    const row = db.bests.read(first.clips, a.raw).records[0]
    delete row.recording!.group
    delete row.laps
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(row))
    raw.close()
    expect(await db.bests.record('second.gpo', next.payload, verify)).toBe(false)
    expect(db.bests.read(next.clips, a.raw).records).toEqual([row])
    next.clips[0].video.path = join('elsewhere', next.clips[0].video.fileName)
    expect(db.bests.read(next.clips, a.raw).coverage).toBeNull()
    expect(await db.bests.record('first.gpo', first.payload, verify)).toBe(true)
    expect(await db.bests.record('second.gpo', next.payload, verify)).toBe(true)
    expect(db.bests.read(next.clips, a.raw).held).toEqual([])
    db.close()
  })

  it('does not replace partial overlaps, reversed sequences, conflicting manual dates or another layout', async () => {
    const { db, a } = database()
    const full = chapters(utc, utc + 150000), opposite = fixture('reverse.mp4', 60000, -1)
    const read = () => db.bests.read(full.imported.clips, db.read(), 'Loop')
    const part = chapter(full, 0)
    await db.bests.record('first.gpo', part, verify)
    expect(db.replace(a.raw, opposite.raw)).toBe(true)
    expect(read().coverage).toBe('overlap')
    expect(await db.bests.record('other.gpo', { ...opposite.payload,
      imported: { ...opposite.payload.imported, clips: full.imported.clips } }, verify)).toBe(false)
    db.replace(opposite.raw, a.raw)
    await db.bests.record('second.gpo', chapter(full, 1), verify)
    const separate = read().records
    expect(separate).toHaveLength(2)
    separate.forEach((r, i) => db.bests.edit(r, { action: 'date', date: '2025-05-0' + (i + 1) }))
    expect(await db.bests.record('full.gpo', full, verify)).toBe(false)
    expect(read().records).toHaveLength(2)
    db.bests.edit(read().records[0], { action: 'date', date: null })
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    const complete = read()
    expect(complete.records).toHaveLength(1)
    const reverse = structuredClone(full)
    reverse.imported.clips.reverse()
    expect(await db.bests.record('reverse.gpo', reverse, verify)).toBe(false)
    const partial = structuredClone(full)
    partial.imported.clips[0] = fixture('new.mp4').clips[0]
    expect(await db.bests.record('partial.gpo', partial, verify)).toBe(false)
    expect(read()).toEqual(complete)
    db.close()
  })

  it('quarantines old overlapping rows and reconciles them even if resaving the full result is otherwise a no-op', async () => {
    const { db, a, file } = database()
    const full = chapters(), short = chapter(full, 1)
    const read = () => db.bests.read(full.imported.clips, a.raw, 'Loop')
    await db.bests.record('short.gpo', short, verify)
    const fragment = read().records[0]
    await db.bests.record('full.gpo', full, verify)
    const complete = read()
    const raw = new DatabaseSync(file)
    raw.prepare('INSERT INTO personal_bests VALUES(?,?,?)').run(fragment.source, fragment.project, JSON.stringify(fragment))
    raw.close()
    expect(read().held.sort()).toEqual([fragment.source, complete.source].sort())
    expect(await db.bests.record('full.gpo', full, verify)).toBe(true)
    expect(read()).toEqual(complete)
    db.close()
  })

  it.each(['date', 'layout', 'old chapter', 'compatible'])('never releases part of a held recording on automatic removal (%s)', async conflict => {
    const { db, a, file } = database()
    const full = chapters(), part = chapter(full, 1)
    const read = () => db.bests.read(full.imported.clips, a.raw, 'Loop')
    await db.bests.record('part.gpo', part, verify)
    const fragment = read().records[0]
    await db.bests.record('full.gpo', full, verify)
    const complete = read().records[0]
    expect(db.bests.edit(complete, { action: 'date', date: '2025-05-04' })).toBe(true)
    fragment.drivingDate = conflict === 'date' ? '2025-05-05' : '2025-05-04'
    if (conflict === 'layout') fragment.layout = digest('different layout')
    if (conflict === 'old chapter') delete fragment.recording
    const raw = new DatabaseSync(file)
    raw.prepare('INSERT INTO personal_bests VALUES(?,?,?)').run(fragment.source, fragment.project, JSON.stringify(fragment))
    raw.close()
    const original = read()
    expect(original.held).toHaveLength(2)
    for (const attempt of [gpsOff(full), { ...full, startFinishRadiusM: 12 }, gpsOff(fixture('unrelated.mp4').payload)]) {
      expect(await db.bests.record('full.gpo', attempt, verify)).toBe(false)
      expect(read()).toEqual(original)
      expect(db.bests.lookup(fragment.source)).toBeUndefined()
    }
    const ok = conflict === 'compatible'
    expect(await db.bests.record('full.gpo', { ...full, excludedLaps: excludeAll }, verify)).toBe(ok)
    if (ok) expect(read().records).toEqual([])
    else expect(read()).toEqual(original)
    db.close()
  })

  it.each([true, false])('keeps independent GoPro directories distinct without rewriting the old row (path hashes %s)', async known => {
    const { db, a, file } = database()
    const old = fixture('GH029081.MP4', 60000, 1, utc), next = fixture('GH019081.MP4', 61000, 1, utc + 86400000)
    next.clips[0].video.path = join('other', 'GH019081.MP4')
    await db.bests.record('A.gpo', old.payload, verify)
    const row = db.bests.read(old.clips, a.raw).records[0]
    delete row.recording!.group
    if (!known) delete row.recording!.chapters
    const raw = new DatabaseSync(file)
    raw.prepare('UPDATE personal_bests SET data=?').run(JSON.stringify(row))
    raw.close()
    const preview = db.bests.read(next.clips, a.raw, 'Loop')
    expect(preview.coverage).toBe(known ? null : 'overlap')
    expect(await db.bests.record('B.gpo', next.payload, verify)).toBe(known)
    db.close()
    const reopened = openTrackDatabase(file)
    const history = reopened.bests.read(next.clips, a.raw, 'Loop')
    expect(history.held).toEqual([])
    expect(history.records).toHaveLength(known ? 2 : 1)
    expect(reopened.bests.lookup(row.source)).toEqual(row)
    if (known) {
      // Simulate the pair already quarantined by an older build. Reopening the
      // exact project can now establish the directory distinction on that row.
      const previous = reopened.bests.lookup(history.source!)!
      delete previous.recording!.otherDirectoryPaths
      const legacy = new DatabaseSync(file)
      legacy.prepare('UPDATE personal_bests SET data=? WHERE source=?').run(JSON.stringify(previous), previous.source)
      legacy.close()
      expect(reopened.bests.read(next.clips, a.raw).held).toHaveLength(2)
      expect(await reopened.bests.record('copy.gpo', next.payload, verify)).toBe(true)
      expect(reopened.bests.read(old.clips, a.raw).held).toEqual([])
      expect(reopened.bests.lookup(row.source)).toEqual(row)
    }
    reopened.close()
  })

  it.each([true, false])('orders competing takes with different second-chapter durations (distinct times %s)', async distinct => {
    const { db, a, file } = database(), second = openTrackDatabase(file)
    const first = chapters(utc, utc + 707200), later = chapters(utc + 3600000, utc + 4307200)
    for (const p of [first, later]) p.imported.clips.forEach(({ video }, i) => {
      video.path = join(dirname(file), 'GH0' + (i + 1) + '9081.MP4')
      video.durationMs = !i ? 707200 : p === first ? 565080 : 19640
    })
    if (!distinct) first.imported.clips.forEach(c => { delete c.video.recordedUtcMs })
    expect(sharesChapter(first.imported.clips, later.imported.clips)).toBe(!distinct)
    for (const { video } of later.imported.clips) writeFileSync(video.path, 'afternoon')
    expect(await db.bests.record('pm.gpo', later, verify)).toBe(true)
    const accepted = await db.bests.record('pm.gpo', { ...later, excludedLaps: excludeAll }, async (...args) => {
      // With ambiguous times there is no safe way to insert the other take here.
      if (distinct) {
        for (const { video } of first.imported.clips) writeFileSync(video.path, 'morning')
        expect(await second.bests.record('am.gpo', first, verify)).toBe(true)
      }
      return verify(...args)
    })
    expect(accepted).toBe(true)
    expect(db.bests.read(a.clips, a.raw).records.map(r => r.projectName)).toEqual(distinct ? ['am.gpo'] : [])
    const inserted = await db.bests.record('am.gpo', first, async (...args) => {
      expect(await second.bests.record('pm.gpo', { ...later, excludedLaps: excludeAll }, verify)).toBe(true)
      return verify(...args)
    })
    expect(inserted).toBe(distinct)
    second.close()
    db.close()
  })

  it.each([true, false])('blocks stale writes across SQLite connections when the full save excludes all laps (%s)', async exclude => {
    const { db, a, file } = database()
    const second = openTrackDatabase(file), full = chapters()
    const written = await db.bests.record('short.gpo', chapter(full, 1), async (...args) => {
      expect(await second.bests.record('long.gpo', exclude ? { ...full, excludedLaps: excludeAll } : full, verify)).toBe(true)
      return verify(...args)
    })
    expect(written).toBe(false)
    expect(db.bests.read(a.clips, a.raw).records.map(r => r.projectName)).toEqual(exclude ? [] : ['long.gpo'])
    second.close()
    db.close()
  })

  it('filters one timing group and compares against a visible baseline with stable ordering and undated sessions last', async () => {
    const { db, a } = database()
    for (const session of [fixture('morning.mp4', 59000, 1, utc), fixture('noon.mp4', 60000, 1, utc + 43200000),
      fixture('manual.mp4', 58000, 1, utc - 86400000), a]) {
      await db.bests.record(session.clips[0].video.fileName.split('.')[0] + '.gpo', session.payload, verify)
    }
    const read = () => db.bests.read(a.clips, db.read(), 'Loop')
    const find = (name: string) => read().records.find(r => r.projectName === name + '.gpo')!
    const layout = read().layout!
    db.bests.edit(find('manual'), { action: 'date', date: '2025-05-02' })
    const reverse = fixture('reverse.mp4', 50000, -1)
    db.replace(a.raw, reverse.raw)
    await db.bests.record('reverse.gpo', reverse.payload, verify)
    const list = (options: Partial<SessionFilter> = {}) => sessionList(read().records,
      { order: 'newest', query: '', baseline: '', day: '', layout, ...options })
    const names = (filter: Partial<SessionFilter>) => list(filter).rows.map(r => r.videos[0].split('.')[0])
    expect(list()).toMatchObject({ days: ['2025-05-02', '2025-05-01', 'unknown'], total: 4, base: find('manual') })
    expect(names({})).toEqual(['manual', 'noon', 'morning', 'A'])
    expect(names({ order: 'oldest' })).toEqual(['morning', 'noon', 'manual', 'A'])
    expect(names({ order: 'fastest' }).slice(0, 2)).toEqual(['manual', 'morning'])
    expect(names({ day: 'unknown' })).toEqual(['A'])
    expect(names({ day: '2025-05-01', query: ' NOON.MP4 ' })).toEqual(['noon'])
    expect(names({ query: 'MORNING.GPO' })).toEqual(['morning'])
    const baseline = find('noon').source
    expect(names({ query: baseline.slice(0, 8) })).toEqual(['noon'])
    expect(list({ baseline }).base?.source).toBe(baseline)
    expect(list({ baseline: find('reverse').source }).base).toEqual(find('manual'))
    expect(list({ baseline, day: '2025-05-02' }).selected).toBeUndefined()
    expect(list({ baseline, query: 'none' }).base).toBeUndefined()
    db.bests.edit(find('noon'), { action: 'delete' })
    expect(list({ baseline }).base).toEqual(find('manual'))
    db.close()
  })
})
