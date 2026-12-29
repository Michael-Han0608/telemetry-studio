import type { CrossingAdjustments, CrossingIgnoreSet, LapExclusionSet, SectorTimingSettings, TrackCorner, TimingLine, TelemetryData, WidgetInstance } from '../../shared/types'

export interface FrameWorkerData {
  /** Transparent MOV takes straight RGBA from preview-sized widget viewports. */
  transparentHud?: boolean
  width: number
  height: number
  widgets: WidgetInstance[]
  telemetry: TelemetryData
  startFinish: TimingLine | null
  startFinishRadiusM: number
  sectorTiming?: SectorTimingSettings
  reference?: import('../../shared/project/reference').AlignedReference
  corners?: TrackCorner[]
  excludedLaps?: LapExclusionSet
  crossingAdjustmentsMs: CrossingAdjustments
  ignoredCrossings: CrossingIgnoreSet
  trimStartMs: number
  trimEndMs: number
  defaultFontFamily: string
  assetDirectories: { fonts: string; icons: string }
}

export interface FrameRequest {
  kind: 'render'
  index: number
  sampleCts: number
  elapsedMs: number
}

export type FrameResponse =
  | { kind: 'ready' }
  | { kind: 'frame'; index: number; pixels: Uint8Array; renderMs: number }
  | { kind: 'error'; message: string; stack?: string }
