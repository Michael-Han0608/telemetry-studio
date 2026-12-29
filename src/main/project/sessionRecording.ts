import { basename, dirname, join, resolve } from 'node:path'
import type { BestRecord } from '../../shared/project/bestHistory'
import type { ClipInfo } from '../../shared/types'
import { parseGoProClipName } from '../video/goproClipOrder'
import { digest } from './snapshots'

export function canonical(path: string): string {
  return process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
}
export function projectKey(path: string) { return digest(canonical(path)) }

type Part<T = number> = { pathKey?: string; durationMs?: number; name: string; time: T | null }
type Sequence<T = number> = {
  parts: Part<T>[]; family?: string; group?: string; recordingId?: string; directory?: string; otherDirectoryPaths?: string[]
}

function goProId(names: string[]) {
  const ids = names.map(name => parseGoProClipName(name)?.recordingId)
  return ids.every(id => id === ids[0]) ? ids[0] : undefined
}

export function sequence(clips: ClipInfo[]): Sequence {
  const parts = clips.map(({ video }) => ({ pathKey: projectKey(video.path), durationMs: video.durationMs,
    name: basename(video.path).toLowerCase(), time: video.recordedUtcMs ?? null }))
  // Separate GoPro chapters can have no path in common. A directory and recording
  // number can flag a possible duplicate, but cannot authorize replacing a result.
  const recordingId = goProId(parts.map(p => p.name))
  if (!recordingId) return { parts }
  const directory = canonical(dirname(clips[0].video.path))
  if (!clips.every(c => canonical(dirname(c.video.path)) === directory)) return { parts }
  return { parts, directory, recordingId, group: digest(JSON.stringify([directory, recordingId])) }
}

export function savedSequence(record: BestRecord): Sequence {
  const parts = record.videos.map((name, i) => ({
    ...record.recording?.chapters?.[i], name,
    time: record.recording?.times[i] ?? (i === 0 && record.cameraUtc ? Date.parse(record.cameraUtc) : null)
  }))
  return { parts, family: record.recording?.family, group: record.recording?.group, recordingId: goProId(record.videos),
    otherDirectoryPaths: record.recording?.otherDirectoryPaths }
}

// Revision markers outlive the result, including an exclusion that saved no row.
// Retain only equality evidence, never literal filenames, directories or camera times.
export function revisionSequence({ parts, group, recordingId }: Sequence): Sequence<string> {
  return { group, recordingId: recordingId && digest(recordingId), parts: parts.map(({ pathKey, durationMs, name, time }) => ({
    pathKey, durationMs, name: digest(name.toLowerCase()), time: time == null ? null : digest(String(time))
  })) }
}

function sameTime(a: Part<number | string>, b: Part<number | string>) {
  return a.time == null || b.time == null || a.time === b.time
}

function sameChapter(a: Part<number | string>, b: Part<number | string>) {
  if (!sameTime(a, b)) return false
  if (a.pathKey && a.pathKey === b.pathKey) return true
  if (a.name.toLowerCase() !== b.name.toLowerCase()) return false
  // Old summaries do not always have per-chapter evidence. With two known,
  // different paths, require a matching timestamp and duration as well.
  return !a.pathKey || !b.pathKey || (a.time != null && a.time === b.time && a.durationMs === b.durationMs)
}

// Keep a verifiable distinction when only an older sibling lacks a directory group.
// A missing hash or mixed evidence is inconclusive. Never infer the old directory.
export function otherDirectoryPaths(current: Sequence<number | string>, saved: Sequence<number | string>): string[] {
  const { directory, recordingId } = current
  if (!directory || !recordingId || recordingId !== saved.recordingId || saved.group) return []
  const paths: string[] = []
  for (const p of saved.parts) {
    if (!p.pathKey || p.pathKey === projectKey(join(directory, p.name))) return []
    paths.push(p.pathKey)
  }
  return paths
}

function differentDirectory(a: Sequence<number | string>, b: Sequence<number | string>) {
  return a.directory ? otherDirectoryPaths(a, b).length > 0 :
    !!a.group && b.parts.every(p => p.pathKey && a.otherDirectoryPaths?.includes(p.pathKey))
}

export function sharesVideo(a: Sequence<number | string>, b: Sequence<number | string>) {
  if (a.parts.some(x => b.parts.some(y => sameChapter(x, y)))) return true
  if (!a.recordingId || a.recordingId !== b.recordingId ||
      a.parts.some(x => b.parts.some(y => x.name.toLowerCase() === y.name.toLowerCase()))) return false
  if (a.group && b.group) return a.group === b.group
  return !differentDirectory(a, b) && !differentDirectory(b, a)
}

// For the same ordered paths, a known difference on any chapter identifies two
// takes. Shared chapters still disqualify them from referencing each other.
export function competing(a: Sequence<number | string>, b: Sequence<number | string>) {
  // Legacy summaries may only have the digest of the ordered paths and durations.
  const sameSequence = (a.family && a.family === b.family) ||
    a.parts.every((x, i) => x.pathKey && x.pathKey === b.parts[i]?.pathKey)
  if (a.parts.length === b.parts.length && sameSequence && a.parts.some((x, i) => !sameTime(x, b.parts[i]))) return false
  return sharesVideo(a, b)
}

// Only a unique, contiguous, strictly longer sequence can replace a chapter-only
// summary. A name, a shared directory or an overlapping subsequence is insufficient.
export function containedAt(full: Sequence, part: Sequence): number {
  if (part.parts.length >= full.parts.length) return -1
  let offset = -1
  for (let i = 0; i <= full.parts.length - part.parts.length; i++) {
    if (!part.parts.every((p, j) => {
      const c = full.parts[i + j]
      return p.pathKey === c.pathKey && !!p.pathKey && p.durationMs === c.durationMs && sameTime(c, p)
    })) continue
    if (offset !== -1) return -1
    offset = i
  }
  return offset
}

// Older databases may already contain overlapping summaries. Keep both accessible
// for reconciliation, but rank neither and never offer either as a reference.
export function heldSources(records: BestRecord[]): string[] {
  const held = new Set<string>()
  const seen = new Map<string, { source: string; videos: Sequence }[]>()
  for (const record of records) {
    const videos = savedSequence(record)
    const keys = new Set(videos.parts.map(p => p.name.toLowerCase()))
    for (const part of videos.parts) if (part.pathKey) keys.add(part.pathKey)
    if (videos.recordingId) keys.add('gopro:' + videos.recordingId)
    const item = { source: record.source, videos }
    const checked = new Set<string>()
    for (const key of keys) {
      const bucket = seen.get(key) ?? []
      for (const other of bucket) {
        if (checked.has(other.source)) continue
        checked.add(other.source)
        if (competing(videos, other.videos)) {
          held.add(other.source)
          held.add(record.source)
        }
      }
      bucket.push(item)
      seen.set(key, bucket)
    }
  }
  return [...held]
}
