import { ElectronAPI } from '@electron-toolkit/preload'
import type { ReferenceRequest, ReferenceResult, ReferenceTarget } from '../shared/project/reference'
import type { BestEdit, BestHistory, BestRecord } from '../shared/project/bestHistory'
import type { ClipInfo, ImuArchive, MotionMode, MotionSolution, TelemetryData, OverlayExportRequest } from '../shared/export/overlayExport'
import type { VboLog, ImportResult, ProjectPayload, ImportProgress, VideoMeta, WidgetInstance, WidgetLayoutPreset, RecentProject, UpdateCheckResult } from '../shared/types'

interface ExportProgress {
  done: number
  total: number
}

interface Api {
  loadReference: (target: ReferenceTarget, request: ReferenceRequest) => Promise<ReferenceResult>
  referenceUnchanged: (source: string, project: string, stamp: string) => Promise<boolean>
  readBests: (clips: ClipInfo[], raw: string | null, name?: string) => BestHistory | null
  editBest: (previous: BestRecord, change: BestEdit) => boolean
  onBestsChanged: (callback: (annotationsOnly: boolean) => void) => () => void
  readTrackLibrary: () => { raw: string | null } | null
  replaceTrackLibrary: (previous: string | null, next: string) => boolean
  onTracksChanged: (callback: () => void) => () => void
  setLanguage: (lang: string) => void
  pickVideoFiles: () => Promise<string[]>
  analyzeMotion: (telemetry: TelemetryData, mode: MotionMode) => Promise<MotionSolution>
  readImu: (clips: ClipInfo[], archive: ImuArchive[]) => Promise<ImuArchive[]>
  pickVbo: () => Promise<VboLog | null>
  importVideo: (filePaths: string[], external?: boolean) => Promise<ImportResult>
  addClips: (existing: ImportResult, filePaths: string[]) => Promise<ImportResult>
  ensurePreviewProxy: (video: VideoMeta, forceTranscode?: boolean) => Promise<string>
  saveProject: (payload: ProjectPayload) => Promise<string | null>
  loadProject: () => Promise<ProjectPayload | null>
  loadProjectFromPath: (projectPath: string) => Promise<ProjectPayload>
  listRecentProjects: () => Promise<RecentProject[]>
  /** deliveryPresetId: an id from shared/export/deliveryPresets.ts, or omitted/undefined for the
   *  default "source quality" export (unchanged, quality-based CRF encode at the source resolution). */
  exportVideo: (payload: ProjectPayload, deliveryPresetId?: string, request?: OverlayExportRequest) => Promise<string | null>
  cancelExport: () => Promise<void>
  listLayoutPresets: () => Promise<WidgetLayoutPreset[]>
  saveLayoutPreset: (name: string, widgets: WidgetInstance[]) => Promise<WidgetLayoutPreset[]>
  deleteLayoutPreset: (id: string) => Promise<WidgetLayoutPreset[]>
  hasAutosave: () => Promise<boolean>
  saveAutosave: (payload: ProjectPayload) => Promise<void>
  loadAutosave: () => Promise<ProjectPayload | null>
  clearAutosave: () => Promise<void>
  getAppVersion: () => Promise<string>
  getChangelog: () => Promise<string>
  checkForUpdate: () => Promise<UpdateCheckResult | null>
  listSystemFonts: () => Promise<string[]>
  /** False on macOS -- Squirrel.Mac (Electron's auto-updater mechanism there) requires the app be
   *  code-signed to replace itself, and this project has no Apple Developer ID. See main/app/updater.ts. */
  isInAppUpdateSupported: () => Promise<boolean>
  startUpdate: () => Promise<void>
  quitAndInstallUpdate: () => Promise<void>
  onExportProgress: (callback: (progress: ExportProgress) => void) => () => void
  onImportProgress: (callback: (progress: ImportProgress) => void) => () => void
  onPreviewProxyProgress: (callback: (progress: { fraction: number }) => void) => () => void
  onExportEncoder: (callback: (info: { label: string }) => void) => () => void
  onExportCancelled: (callback: () => void) => () => void
  onUpdateProgress: (callback: (percent: number) => void) => () => void
  onUpdateDownloaded: (callback: () => void) => () => void
  onUpdateError: (callback: (message: string) => void) => () => void
}

declare global {
  interface Window {
    electron: ElectronAPI
    api: Api
  }
}
