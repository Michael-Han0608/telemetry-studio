import { access, stat, readFile, rename, unlink, writeFile } from 'fs/promises'
import { constants } from 'fs'
import { createHash, randomUUID } from 'crypto'
import { basename, dirname, join, resolve } from 'path'
import { parseProjectFile, telemetryDataSchema, type ProjectFile } from '../../shared/project/schema'

// Autosave, clear and save can all arrive before the previous IPC request finishes.
const pending = new Map<string, Promise<unknown>>()
export async function queueProject<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
  const result = (pending.get(key) ?? Promise.resolve()).then(task, task)
  pending.set(key, result)
  try { return await result }
  finally { if (pending.get(key) === result) pending.delete(key) }
}

export function digest(data: string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Opening and backup rotation must agree on whether the project is usable.
 * A disconnected video drive can invalidate a save even when the digest matches. */
export async function readProjectInputs(path: string, project: ProjectFile) {
  for (const { video } of project.clips) {
    try {
      if (!(await stat(video.path)).isFile()) throw new Error('Not a file')
      await access(video.path, constants.R_OK)
    } catch {
      throw new Error('Source video not found: ' + video.path)
    }
  }
  const raw = await readFile(join(dirname(path), project.telemetryCacheFile), 'utf8')
  if (project.telemetryDigest && project.telemetryDigest !== digest(raw)) {
    throw new Error('Telemetry cache does not match the saved project.')
  }
  return telemetryDataSchema.parse(JSON.parse(raw))
}

export const backupPath = (path: string): string => path + '.previous'

// Only files created by this writer for this exact basename can be retired.
// In particular never unlink arbitrary relative paths from an imported project.
function ownedCache(path: string, snap: ProjectFile): string | null {
  const expected = basename(path) + '.' + snap.id + '.telemetry.json'
  return /^[a-f0-9-]{36}$/i.test(snap.id) && snap.telemetryDigest && snap.telemetryCacheFile === expected
    ? join(dirname(path), expected) : null
}

async function snapshot(path: string): Promise<{ raw: string; project: ProjectFile } | null> {
  let raw: string
  try { raw = await readFile(path, 'utf8') }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  try { return { raw, project: parseProjectFile(JSON.parse(raw)) } }
  catch { return null }
}

async function remove(path: string): Promise<void> {
  await unlink(path).catch(() => { /* A housekeeping failure must not invalidate a published save. */ })
}

async function publish(path: string, raw: string): Promise<void> {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, raw, { flag: 'wx', flush: true })
    await rename(tmp, path)
  } finally { await remove(tmp) }
}

export async function saveSnapshot(path: string, project: ProjectFile, data: string): Promise<void> {
  const old = await snapshot(path)
  const backup = backupPath(path)
  const previous = await snapshot(backup)
  let validOld = false
  if (old) {
    try {
      await readProjectInputs(path, old.project)
      validOld = true
    } catch {
      // A damaged current generation must not evict the last known good one.
    }
  }
  const cache = join(dirname(path), project.telemetryCacheFile)
  try {
    await writeFile(cache, data, { flag: 'wx', flush: true })
    if (old && validOld) await publish(backup, old.raw)
    await publish(path, JSON.stringify(project, null, 2))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') await remove(cache)
    throw err
  }
  if (validOld && previous && previous.project.telemetryCacheFile !== old?.project.telemetryCacheFile) {
    const retired = ownedCache(path, previous.project)
    if (retired && retired !== cache) await remove(retired)
  }
}

export function removeAutosave(path: string): Promise<void> {
  return queueProject(path, async () => {
    for (const file of [backupPath(path), path]) {
      const saved = await snapshot(file)
      await unlink(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      const cache = saved && ownedCache(path, saved.project)
      if (cache) await remove(cache)
    }
    await remove(path + '.telemetry.json') // Pre-0.2.1 autosave only.
  })
}
