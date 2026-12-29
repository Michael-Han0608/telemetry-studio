import { ipcMain, dialog, BrowserWindow, app, type MessageBoxOptions, type OpenDialogOptions } from 'electron'
import type { ResultRemoval } from '../../shared/project/bestHistory'
import type { referenceStore } from '../project/referenceStore'
import { referenceTarget, type ReferenceRequest, type ReferenceResult, type ReferenceTarget } from '../../shared/project/reference'
import { basename } from 'path'
import { isDeepStrictEqual } from 'node:util'
import { Worker } from 'node:worker_threads'
import motionWorkerPath from '../telemetry/motionWorker?modulePath'
import { motionModeSchema, telemetryDataSchema } from '../../shared/project/schema'
import { readFile, stat } from 'fs/promises'
import { cameraTrack, selectSource } from '../../shared/telemetry/external'
import { parseVbo } from '../../shared/telemetry/vbo'
import { ensurePreviewProxy } from '../video/previewProxy'
import { probeAndParseClip, buildImportResult, sliceClipTelemetry, type ProbedClip } from '../video/clipImport'
import { orderAndValidateGoProClipPaths } from '../video/goproClipOrder'
import { loadWithRecovery, saveProjectToFile } from '../project/persistence'
import { listLayoutPresets, saveLayoutPreset, deleteLayoutPreset, defaultLayoutPresetsFilePath } from '../project/layoutPresets'
import { autosaveProjectPath, hasAutosave, clearAutosave } from '../project/autosave'
import { listRecentProjects, addRecentProject, removeRecentProject, defaultRecentProjectsFilePath } from '../project/recentProjects'
import { defaultChangelogPath, readChangelog } from '../app/changelog'
import { checkForUpdate } from '../app/updateCheck'
import { SUPPORTS_IN_APP_UPDATE, startUpdate, quitAndInstallUpdate } from '../app/updater'
import { listSystemFonts } from '../app/systemFonts'
import { throwIfExportCancelled } from '../export/exportCancellation'
import { runExport, ExportCancelledError, InsufficientDiskSpaceError } from '../export/runExport'
import { createTelemetrySampler } from '../../shared/telemetry/sampleAt'
import { findDeliveryPreset, resolvePresetDimensions } from '../../shared/export/deliveryPresets'
import { exportWidgets, overlayExportRequestSchema, type OverlayExportRequest } from '../../shared/export/overlayExport'
import type { ClipInfo, ImuArchive, MotionSolution, ImportResult, ProjectPayload, VideoMeta, WidgetInstance, WidgetLayoutPreset, RecentProject, UpdateCheckResult } from '../../shared/types'

let chinese = false
const PROJECT_FILTERS = [{ name: 'Telemetry Studio Project', extensions: ['gpo'] }]
const VIDEO_FILTERS = [{ name: 'Video', extensions: ['mp4', 'mov', 'MP4', 'MOV'] }]
const EXPORT_CRF = 18

// Only one export can run at a time (the renderer already disables the Export button while
// isExporting), so a single module-level controller is enough to correlate a `export:cancel` call
// with whichever export is currently in flight -- no id/correlation scheme needed.
let currentExportController: AbortController | null = null

function loadProjectFromFile(path: string): Promise<ProjectPayload> {
  return loadWithRecovery(path, async () => {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      message: chinese ? '无法读取这次保存的工程。要打开上一份完整存档吗？' : 'This save cannot be read. Open the previous complete save?',
      detail: path,
      buttons: chinese ? ['打开上一份存档', '取消'] : ['Open previous save', 'Cancel'],
      defaultId: 0, cancelId: 1
    })
    return response === 0
  })
}

async function analyzeMotion(input: unknown, modeInput: unknown): Promise<MotionSolution> {
  const mode = motionModeSchema.parse(modeInput)
  if (mode === 'gps') return { mode, segments: [] }
  const telemetry = telemetryDataSchema.parse(input)
  const worker = new Worker(motionWorkerPath, { workerData: { telemetry, mode }, execArgv: [] })
  return new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error('Motion analysis worker exited (' + code + ')')))
  })
}

export function registerIpcHandlers(recordBests: (path: string, payload: ProjectPayload,
  confirmRemoval: (summary: ResultRemoval) => Promise<boolean>) => Promise<boolean | 'media'>,
  references?: ReturnType<typeof referenceStore>): void {
  ipcMain.handle('reference:unchanged', (_event, source: string, project: string, stamp: string) =>
    references?.unchanged(source, project, stamp) ?? false)
  ipcMain.handle('reference:load', async (_event, target: ReferenceTarget, request: ReferenceRequest): Promise<ReferenceResult> => {
    if (!references) return { kind: 'unavailable' }
    let picked: string | undefined
    if (request.locate) {
      const result = await dialog.showOpenDialog({ properties: ['openFile'], filters: PROJECT_FILTERS })
      if (result.canceled || !result.filePaths.length) return { kind: 'cancelled' }
      picked = result.filePaths[0]
    }
    try {
      const loaded = await references.load(target, request, picked)
      if (picked && loaded.kind === 'ok') await addRecentProject(defaultRecentProjectsFilePath(), picked)
      return loaded
    } catch { return { kind: 'unavailable' } }
  })
  ipcMain.on('ui:language', (_event, lang) => {
    chinese = lang === 'zh-CN'
    PROJECT_FILTERS[0].name = chinese ? 'Telemetry Studio 工程' : 'Telemetry Studio Project'
    VIDEO_FILTERS[0].name = chinese ? '视频' : 'Video'
  })
  ipcMain.handle('video:pick', async (): Promise<string[]> => {
    const win = BrowserWindow.getFocusedWindow()
    const options: OpenDialogOptions = { properties: ['openFile', 'multiSelections'], filters: VIDEO_FILTERS }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)

    if (result.canceled || result.filePaths.length === 0) return []
    // Ordering and cross-recording validation happen inside video:import/video:add-clips, where
    // any error is caught by the renderer and shown to the user instead of escaping from the file picker.
    return result.filePaths
  })

  // Preview is attempted natively (full-res, no transcode) first -- this only runs when the
  // renderer's <video> element actually fails to play the original file at runtime. `forceTranscode`
  // is set by the renderer on a SECOND call for the same clip, when the first (remuxed) proxy it
  // already tried also failed to play -- see ensurePreviewProxy's own doc comment for why a
  // successful remux isn't proof of playability.
  ipcMain.handle('video:ensure-preview-proxy', async (event, video: VideoMeta, forceTranscode?: boolean): Promise<string> => {
    return ensurePreviewProxy(
      video,
      (fraction) => {
        event.sender.send('video:preview-proxy-progress', { fraction })
      },
      forceTranscode
    )
  })

  ipcMain.handle('telemetry:pick-vbo', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const options: OpenDialogOptions = { properties: ['openFile'], filters: [{ name: 'VBO', extensions: ['vbo', 'VBO'] }] }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    const path = result.filePaths[0]
    if (result.canceled || !path) return null
    if ((await stat(path)).size > 128 * 1024 * 1024) throw new Error('VBO file exceeds 128 MB.')
    return parseVbo(await readFile(path, 'utf8'), basename(path))
  })

  ipcMain.handle('telemetry:motion', (_event, input: unknown, modeInput: unknown) => analyzeMotion(input, modeInput))

  ipcMain.handle('telemetry:read-imu', async (_event, clips: ClipInfo[], existing: ImuArchive[]): Promise<ImuArchive[]> => {
    const archive = [...existing]
    for (let i=0;i<clips.length;i++) {
      const clip = clips[i]
      if (archive.some(a => a.startMs === clip.startOffsetMs)) continue
      if (!(await stat(clip.video.path).catch(() => null))?.isFile()) {
        throw new Error('Source video not found: ' + clip.video.path)
      }
      const probed = await probeAndParseClip(clip.video.path, i, clips.length, undefined, true)
      for (const part of probed.telemetry.imuArchive ?? []) {
        archive.push({ ...part, startMs: part.startMs + clip.startOffsetMs, durationMs: clip.video.durationMs })
      }
    }
    return archive.sort((a,b) => a.startMs-b.startMs)
  })

  ipcMain.handle('video:import', async (event, filePaths: string[], external = false): Promise<ImportResult> => {
    const orderedPaths = orderAndValidateGoProClipPaths(filePaths)
    const probed: ProbedClip[] = []
    for (let i = 0; i < orderedPaths.length; i++) {
      probed.push(
        await probeAndParseClip(orderedPaths[i], i, orderedPaths.length, (progress) => {
          event.sender.send('video:import-progress', progress)
        }, external)
      )
    }
    return buildImportResult(probed, external)
  })

  // Appends more clips to an already-imported project without re-parsing GPMF for clips that are
  // already imported (the expensive part) -- reconstructs their raw per-clip telemetry by slicing
  // it back out of the already-stitched result instead.
  ipcMain.handle('video:add-clips', async (event, existing: ImportResult, newFilePaths: string[]): Promise<ImportResult> => {
    const existingPaths = existing.clips.map((clip) => clip.video.path)
    const orderedCombinedPaths = orderAndValidateGoProClipPaths([...existingPaths, ...newFilePaths])
    const existingOrderStillFirst = existingPaths.every((filePath, index) => orderedCombinedPaths[index] === filePath)
    if (!existingOrderStillFirst) {
      throw new Error(
        'The selected clip belongs before clips already in this timeline after ordering. Import all clips together in a new project.'
      )
    }
    const orderedNewPaths = orderedCombinedPaths.slice(existingPaths.length)

    const sources = existing.telemetry.sources
    const external = Boolean(sources) || existing.telemetry.gpsStream === 'none'
    const camera = { ...existing.telemetry, ...cameraTrack(existing.telemetry) }
    const existingProbed = existing.clips.map((clip) => ({
      video: clip.video,
      telemetry: sliceClipTelemetry(clip, camera)
    }))

    const totalClips = existing.clips.length + orderedNewPaths.length
    const newProbed: ProbedClip[] = []
    for (let i = 0; i < orderedNewPaths.length; i++) {
      const clipIndex = existing.clips.length + i
      newProbed.push(
        await probeAndParseClip(orderedNewPaths[i], clipIndex, totalClips, (progress) => {
          event.sender.send('video:import-progress', progress)
        }, external)
      )
    }
    const combined = buildImportResult([...existingProbed, ...newProbed], external)
    if (sources) combined.telemetry = selectSource(combined.telemetry, { ...sources, camera: cameraTrack(combined.telemetry) })
    // Fits are chapter-local. Keep the old prefix only if the active GPS
    // (including VBO timing) and archived chapters are unchanged. Await the
    // worker before returning so a failure cannot replace the current project.
    const prior = existing.telemetry.motion
    if (prior) {
      const t = combined.telemetry, cutoff = existing.telemetry.videoDurationMs
      const before = (p: { cts: number }) => p.cts < cutoff
      const unchanged = prior.segments.length > 0 && prior.segments.at(-1)!.endMs < cutoff &&
        combined.clips[existing.clips.length]?.startOffsetMs === cutoff &&
        isDeepStrictEqual(t.samples.filter(before), existing.telemetry.samples.filter(before)) &&
        isDeepStrictEqual(t.imuArchive?.filter(a => a.startMs < cutoff), existing.telemetry.imuArchive)
      const input = unchanged ? { ...t, imuArchive: t.imuArchive?.filter(a => a.startMs >= cutoff),
        samples: t.samples.filter(p => p.cts >= cutoff) } : t
      const fitted = await analyzeMotion(input, prior.mode)
      t.motion = unchanged ? { mode: prior.mode, segments: [...prior.segments, ...fitted.segments] } : fitted
    }
    return combined
  })

  ipcMain.handle('project:save', async (_event, payload: ProjectPayload): Promise<string | null> => {
    const win = BrowserWindow.getFocusedWindow()
    const result = win
      ? await dialog.showSaveDialog(win, { filters: PROJECT_FILTERS, defaultPath: 'project.gpo' })
      : await dialog.showSaveDialog({ filters: PROJECT_FILTERS, defaultPath: 'project.gpo' })

    if (result.canceled || !result.filePath) return null
    await saveProjectToFile(result.filePath, payload)
    let warning: string | undefined
    try {
      let cancelled = false
      const recorded = await recordBests(result.filePath, payload, async ({ results, notes, chapterNotes }) => {
        const chapters = chapterNotes ? (chinese ? `其中 ${chapterNotes} 条来自单独保存的章节。`
          : `This includes ${chapterNotes} ${chapterNotes === 1 ? 'note' : 'notes'} from separately saved chapters. `) : ''
        const options: MessageBoxOptions = {
          type: 'warning', defaultId: 0, cancelId: 0,
          message: chinese ? `工程已保存。要移除 ${results} 条本机成绩并删除 ${notes} 条备注吗？`
            : `Project saved. Remove ${results} local ${results === 1 ? 'result' : 'results'} and delete ${notes} ${notes === 1 ? 'note' : 'notes'}?`,
          detail: chapters + (chinese
            ? '恢复圈次或重新保存工程都不会自动恢复备注。取消将保留原有成绩和备注，工程文件已保存。'
            : 'Restoring laps or saving again will not recover deleted notes. Cancel to keep the existing results and notes. The project file is already saved.'),
          buttons: chinese ? ['取消，保留成绩和备注', '移除成绩并删除备注'] : ['Cancel and keep results and notes', 'Remove results and delete notes']
        }
        const choice = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
        cancelled = choice.response !== 1
        return !cancelled
      })
      if (recorded === 'media') warning = chinese
        ? '工程已保存。视频内容与历史记录不符或暂时无法读取，已保留原成绩和驾驶日期。请恢复原视频后重试。若是另一段录像，请使用独立的视频路径和工程文件。'
        : 'Project saved. The video has changed or could not be read. Previous results and driving dates were kept. Restore the original video and retry. For a different recording, use separate video and project paths.'
      else if (!recorded && !cancelled) warning = chinese
        ? '工程已保存，本次未更新成绩。可能有其他保存或编辑、录像章节重叠、日期冲突或无法确认相同布局。请在“多场次成绩”中核对最新记录，再保存完整录像工程。'
        : 'Project saved. Results were not updated. Another save or edit may have taken priority, or the recording may have overlapping chapters, conflicting dates or an unverified layout. Check Session history before saving the complete recording again.'
    } catch {
      warning = chinese
        ? '工程已保存，但历史最快圈未更新。请检查赛道库和存储空间，确认成绩后重新保存。'
        : 'Project saved, but personal bests were not updated. Check the track library and storage, then save again.'
    }
    if (warning) await dialog.showMessageBox({ type: 'warning', message: warning })
    await addRecentProject(defaultRecentProjectsFilePath(), result.filePath)
    return result.filePath
  })

  ipcMain.handle('project:load', async (): Promise<ProjectPayload | null> => {
    const win = BrowserWindow.getFocusedWindow()
    const result = win
      ? await dialog.showOpenDialog(win, { properties: ['openFile'], filters: PROJECT_FILTERS })
      : await dialog.showOpenDialog({ properties: ['openFile'], filters: PROJECT_FILTERS })

    if (result.canceled || result.filePaths.length === 0) return null
    const payload = await loadProjectFromFile(result.filePaths[0])
    await addRecentProject(defaultRecentProjectsFilePath(), result.filePaths[0])
    return payload
  })

  // Opens a specific, already-known project path directly (no file picker) -- used by the Recent
  // Projects list on the start screen.
  ipcMain.handle('project:load-path', async (_event, projectPath: string): Promise<ProjectPayload> => {
    try {
      const payload = await loadProjectFromFile(projectPath)
      await addRecentProject(defaultRecentProjectsFilePath(), projectPath)
      return payload
    } catch (err) {
      // The file was likely moved/deleted since it was listed -- drop it so it doesn't keep
      // failing every time it's clicked, then let the real error surface to the UI.
      await removeRecentProject(defaultRecentProjectsFilePath(), projectPath)
      throw err
    }
  })

  ipcMain.handle('recent:list', async (): Promise<RecentProject[]> => listRecentProjects(defaultRecentProjectsFilePath()))

  ipcMain.handle('app:getVersion', (): string => app.getVersion())
  ipcMain.handle('app:getChangelog', async (): Promise<string> => readChangelog(defaultChangelogPath()))
  ipcMain.handle('app:checkForUpdate', async (): Promise<UpdateCheckResult | null> => checkForUpdate(app.getVersion()))
  ipcMain.handle('fonts:listSystem', async (): Promise<string[]> => listSystemFonts())

  ipcMain.handle('updater:supported', (): boolean => SUPPORTS_IN_APP_UPDATE)
  ipcMain.handle('updater:start', (): void => startUpdate())
  ipcMain.handle('updater:quitAndInstall', (): void => quitAndInstallUpdate())

  ipcMain.handle('export:start', async (event, payload: ProjectPayload, deliveryPresetId?: string, rawRequest?: OverlayExportRequest): Promise<string | null> => {
    const request = overlayExportRequestSchema.parse(rawRequest ?? {})
    const widgets = exportWidgets(payload.widgets, request)
    const transparent = request.format !== 'video'
    const saveOptions = transparent
      ? { filters: [{ name: 'Transparent MOV', extensions: ['mov'] }], defaultPath: 'overlay.mov' }
      : { filters: [{ name: 'MP4 Video', extensions: ['mp4'] }], defaultPath: 'export.mp4' }
    const win = BrowserWindow.getFocusedWindow()
    if (currentExportController) throw new Error('An export is already in progress.')
    const controller = new AbortController()
    currentExportController = controller
    try {
      const result = win
        ? await dialog.showSaveDialog(win, saveOptions)
        : await dialog.showSaveDialog(saveOptions)

      throwIfExportCancelled(controller.signal)
      if (result.canceled || !result.filePath) return null

      // Export captures a fresh, verified source after the file dialog. Never trust a
      // renderer curve, silently substitute the session best or send external GPS to a frame worker.
      const link = payload.reference
      const loaded = link && await references?.load(referenceTarget(payload), { ...link, link }).catch(() => null)
      throwIfExportCancelled(controller.signal)
      const reference = loaded?.kind === 'ok' ? loaded.active : undefined
      if (link && !reference) throw new Error('Historical reference unavailable. Recheck it or switch to the session reference before exporting.')
      const { clips } = payload.imported
      const referenceVideo = clips[0].video
      const sampler = createTelemetrySampler(payload.imported.telemetry)

      // No preset (or an unrecognized id) -- the default "source quality" export, byte-for-byte
      // the same settings this app has always used: native resolution, quality-based (CRF) encode.
      const preset = !transparent && deliveryPresetId ? findDeliveryPreset(deliveryPresetId) : null
      const { width, height } = preset
        ? resolvePresetDimensions(preset, referenceVideo.width, referenceVideo.height)
        : { width: referenceVideo.width, height: referenceVideo.height }

      await runExport({
        clips,
        outputPath: result.filePath,
        widgets,
        sampler,
        telemetry: payload.imported.telemetry,
        startFinish: payload.startFinish,
        sectorTiming: payload.sectorTiming,
        reference,
        corners: payload.corners,
        excludedLaps: payload.excludedLaps,
        startFinishRadiusM: payload.startFinishRadiusM,
        crossingAdjustmentsMs: payload.crossingAdjustmentsMs,
        ignoredCrossings: payload.ignoredCrossings,
        trimStartMs: payload.trimStartMs,
        trimEndMs: payload.trimEndMs,
        defaultFontFamily: payload.defaultFontFamily,
        settings: {
          format: request.format,
          width,
          height,
          fps: referenceVideo.fps || 30,
          crf: EXPORT_CRF,
          videoBitrateKbps: preset?.videoBitrateKbps,
          audioBitrateKbps: preset?.audioBitrateKbps,
          renderWorkers: request.renderWorkers
        },
        onProgress: (done, total) => {
          event.sender.send('export:progress', { done, total })
        },
        onEncoderSelected: (label) => {
          event.sender.send('export:encoder', { label })
        },
        signal: controller.signal
      })
      return result.filePath
    } catch (err) {
      if (err instanceof ExportCancelledError) {
        // runExport owns its temporary file and only publishes after success. Leave any
        // pre-existing destination intact when the user cancels.
        event.sender.send('export:cancelled')
        return null
      }
      if (err instanceof InsufficientDiskSpaceError) {
        // runExport already removed its partial temporary file and left any existing destination
        // intact. Treat this like a cancel in the UI, but tell the user why it stopped.
        event.sender.send('export:cancelled')
        const options = {
          type: 'error' as const,
          title: 'Export stopped: not enough disk space',
          message: 'There is not enough free space to finish this export.',
          detail: `The export was cancelled and the partial file was removed. Free up space on the drive containing ${err.outputPath}, or export to a different drive, then try again.`
        }
        if (win && !win.isDestroyed()) await dialog.showMessageBox(win, options)
        else await dialog.showMessageBox(options)
        return null
      }
      throw err
    } finally {
      currentExportController = null
    }
  })

  ipcMain.handle('export:cancel', async (): Promise<void> => {
    currentExportController?.abort()
  })

  ipcMain.handle('layouts:list', async (): Promise<WidgetLayoutPreset[]> => listLayoutPresets(defaultLayoutPresetsFilePath()))

  ipcMain.handle('layouts:save', async (_event, name: string, widgets: WidgetInstance[]): Promise<WidgetLayoutPreset[]> =>
    saveLayoutPreset(defaultLayoutPresetsFilePath(), name, widgets)
  )

  ipcMain.handle('layouts:delete', async (_event, id: string): Promise<WidgetLayoutPreset[]> =>
    deleteLayoutPreset(defaultLayoutPresetsFilePath(), id)
  )

  ipcMain.handle('autosave:has', async (): Promise<boolean> => hasAutosave(autosaveProjectPath()))

  ipcMain.handle('autosave:save', async (_event, payload: ProjectPayload): Promise<void> => {
    await saveProjectToFile(autosaveProjectPath(), payload)
  })

  ipcMain.handle('autosave:load', async (): Promise<ProjectPayload | null> => {
    const projectPath = autosaveProjectPath()
    return hasAutosave(projectPath) ? loadProjectFromFile(projectPath) : null
  })

  ipcMain.handle('autosave:clear', async (): Promise<void> => clearAutosave(autosaveProjectPath()))
}
