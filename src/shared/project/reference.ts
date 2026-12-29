import { z } from 'zod'
import type { ClipInfo, TelemetryData } from '../types'
import { bestInput, type BestInput } from '../telemetry/personalBest'
import type { TimingLap } from '../telemetry/trackTiming'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
// A project can request a local result only. No paths, source telemetry or derived curves on disk.
export const referenceSchema = z.strictObject({
  source: hash, project: hash, layout: hash, sourceGps: hash, targetGps: hash,
  lapNumber: z.int().positive(), startMs: z.number().nonnegative(), timeMs: z.number().positive()
})
export type ReferenceLink = z.infer<typeof referenceSchema>
export type ReferenceTarget = {
  input: BestInput; clips: ClipInfo[]; gps: TelemetryData['gpsStream']; log?: [string, number, number, number]
}
export function referenceTarget(project: Parameters<typeof bestInput>[0]): ReferenceTarget {
  const { clips, telemetry: { gpsStream, sources } } = project.imported
  return { input: bestInput(project), clips, gps: gpsStream,
    log: gpsStream === 'VBO' && sources ? [sources.log.fileName, sources.log.startUtcMs, sources.offsetMs, sources.driftMs] : undefined }
}
export type ReferenceRequest = { source: string; project: string; layout: string; locate?: boolean; link?: ReferenceLink }
export type AlignedReference = { timing: TimingLap; eligible: number[] }
export type ReferenceChoice = { link: ReferenceLink; sectors: number[] }
export type ReferenceIssue = 'layout' | 'line' | 'current' | 'ineligible' | 'same' | 'deleted' | 'changed' |
  'gps' | 'missing' | 'cache' | 'media' | 'wrongFile' | 'cancelled' | 'unavailable'
export type ReferenceResult = { kind: ReferenceIssue } | {
  kind: 'ok'; name: string; choices: ReferenceChoice[]; active?: AlignedReference; stamp: string
}
