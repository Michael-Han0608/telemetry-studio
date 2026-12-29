import { t, setLanguage, useLanguage, translatedError } from './i18n'
import Sources from './components/Sources'
import { useEffect, useMemo, useRef, useState } from 'react'
import Editor from './components/Editor'
import WhatsNewModal from './components/WhatsNewModal'
import ProjectSettingsModal from './components/ProjectSettingsModal'
import ShortcutsHelpModal from './components/ShortcutsHelpModal'
import ToolbarMenu from './components/ToolbarMenu'
import { useProjectStore } from './store/projectStore'
import { useWidgetStore } from './store/widgetStore'
import { useFontStore } from './store/fontStore'
import { detectLapTiming, fastestLapRange } from '@shared/telemetry/laps'
import { formatTime } from '@shared/format'
import { DELIVERY_PRESETS, SOURCE_QUALITY_PRESET_ID, findDeliveryPreset } from '@shared/export/deliveryPresets'
import { ReferenceStatus } from './components/ReferenceSelector'
import type { ImportProgress, ProjectPayload, RecentProject, UpdateCheckResult } from '@shared/types'
import { DEFAULT_RENDER_WORKERS, renderWorkerCountSchema, type ExportFormat, type RenderWorkerCount } from '@shared/export/overlayExport'

const LAST_SEEN_VERSION_KEY = 'gpo-last-seen-version'
const DISMISSED_UPDATE_VERSION_KEY = 'gpo-dismissed-update-version'
const RENDER_WORKERS_KEY = 'gpo-export-render-workers'
const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

const IMPORT_PHASE_LABELS: Record<ImportProgress['phase'], string> = {
  extracting: 'Reading video file',
  parsing: 'Parsing GPS telemetry'
}

/** Fires a real OS notification when an export finishes, so a long export can run in the
 *  background (minimized/unfocused window) without needing to babysit the progress bar. Only
 *  notifies when the window doesn't already have focus -- if the user's watching the progress bar
 *  complete in front of them, a notification on top of that would just be redundant noise. Electron
 *  grants desktop notification permission to the app's own window without a browser-style prompt, so
 *  this is safe to call directly. */
function notifyExportComplete(success: boolean, detail?: string): void {
  if (typeof Notification === 'undefined' || document.hasFocus()) return
  const title = success ? t("Export complete") : t("Export failed")
  const body = success ? t("Your Telemetry Studio export finished.") : (detail ?? t("The export did not complete."))
  if (Notification.permission === 'granted') {
    new Notification(title, { body })
  } else if (Notification.permission !== 'denied') {
    Notification.requestPermission().then((permission) => {
      if (permission === 'granted') new Notification(title, { body })
    })
  }
}

function ImportProgressBanner({ progress }: { progress: ImportProgress }): React.JSX.Element {
  const label = IMPORT_PHASE_LABELS[progress.phase]
  const pct = Math.round(progress.fraction * 100)
  const clipLabel = progress.totalClips > 1 ? `${t("Clip")} ${progress.clipIndex + 1} / ${progress.totalClips} — ` : ''
  return (
    <div className="export-banner">
      <div className="export-banner__bar">
        <div className="export-banner__fill" style={{ width: `${pct}%` }} />
      </div>
      <span>
        {clipLabel}
        {t(label)}… {pct}%
      </span>
    </div>
  )
}

type UpdatePhase = { phase: 'idle' } | { phase: 'downloading'; percent: number } | { phase: 'downloaded' } | { phase: 'error'; message: string }

function UpdateBanner({
  info,
  canUpdateInApp,
  updatePhase,
  onDismiss,
  onStartUpdate,
  onRestartAndInstall
}: {
  info: UpdateCheckResult
  canUpdateInApp: boolean
  updatePhase: UpdatePhase
  onDismiss: () => void
  onStartUpdate: () => void
  onRestartAndInstall: () => void
}): React.JSX.Element {
  return (
    <div className="export-banner export-banner--update">
      <span>{t("A new version (")}{info.latestVersion}{t(") is available — you're on")} {info.currentVersion}.
        {updatePhase.phase === 'error' && <span className="export-banner--error"> {updatePhase.message}</span>}
      </span>
      {updatePhase.phase === 'downloading' && (
        <div className="export-banner__bar">
          <div className="export-banner__fill" style={{ width: `${updatePhase.percent}%` }} />
        </div>
      )}
      <a className="import-button import-button--ghost" href={info.releaseUrl} target="_blank" rel="noreferrer">{t("View release")}</a>
      {canUpdateInApp && (updatePhase.phase === 'idle' || updatePhase.phase === 'error') && (
        <button className="import-button" onClick={onStartUpdate}>{t("Update")}</button>
      )}
      {canUpdateInApp && updatePhase.phase === 'downloading' && (
        <button className="import-button" disabled>{t("Downloading…")} {updatePhase.percent}%
        </button>
      )}
      {canUpdateInApp && updatePhase.phase === 'downloaded' && (
        <button className="import-button" onClick={onRestartAndInstall}>{t("Restart & Install")}</button>
      )}
      <button className="export-banner__dismiss" onClick={onDismiss} title={t("Dismiss until the next release")}>
        ×
      </button>
    </div>
  )
}

// Only persisted fields participate. Playback, selection and library edits
// must not change the project's save indicator or close protection.
function projectSnapshot() {
  const { imported, projectGeneration, startFinish, startFinishRadiusM, sectorTiming, corners, reference, excludedLaps,
    crossingAdjustmentsMs, ignoredCrossings, trimStartMs, trimEndMs, defaultFontFamily } = useProjectStore.getState()
  return [projectGeneration, imported, useWidgetStore.getState().widgets, startFinish, startFinishRadiusM,
    sectorTiming, corners, reference, excludedLaps, crossingAdjustmentsMs, ignoredCrossings, trimStartMs, trimEndMs, defaultFontFamily]
}

function App(): React.JSX.Element {
  const language = useLanguage()
  useEffect(() => { setLanguage(language) }, [])
  const [showSources, setShowSources] = useState(false)
  const languages = (
    <select className="ui-language" value={language} title={t('Language')} aria-label={t('Language')}
      onChange={e => setLanguage(e.target.value === 'zh-CN' ? 'zh-CN' : 'en')}>
      <option value="zh-CN">简体中文</option>
      <option value="en">English</option>
    </select>
  )
  const imported = useProjectStore((s) => s.imported)
  const setImported = useProjectStore((s) => s.setImported)
  const updateImportedClips = useProjectStore((s) => s.updateImportedClips)
  const replaceGpsSource = useProjectStore((s) => s.replaceGpsSource)
  const startFinish = useProjectStore((s) => s.startFinish)
  const setStartFinish = useProjectStore((s) => s.setStartFinish)
  const startFinishRadiusM = useProjectStore((s) => s.startFinishRadiusM)
  const setStartFinishRadiusM = useProjectStore((s) => s.setStartFinishRadiusM)
  const reference = useProjectStore(s => s.reference)
  const sectorTiming = useProjectStore((s) => s.sectorTiming)
  const corners = useProjectStore((s) => s.corners)
  const setCorners = useProjectStore((s) => s.setCorners)
  const setSectorTiming = useProjectStore((s) => s.setSectorTiming)
  const excludedLaps = useProjectStore((s) => s.excludedLaps)
  const setExcludedLaps = useProjectStore((s) => s.setExcludedLaps)
  const crossingAdjustmentsMs = useProjectStore((s) => s.crossingAdjustmentsMs)
  const setCrossingAdjustmentsMs = useProjectStore((s) => s.setCrossingAdjustmentsMs)
  const ignoredCrossings = useProjectStore((s) => s.ignoredCrossings)
  const setIgnoredCrossings = useProjectStore((s) => s.setIgnoredCrossings)
  const trimStartMs = useProjectStore((s) => s.trimStartMs)
  const trimEndMs = useProjectStore((s) => s.trimEndMs)
  const setTrim = useProjectStore((s) => s.setTrim)
  const defaultFontFamily = useProjectStore((s) => s.defaultFontFamily)
  const setDefaultFontFamily = useProjectStore((s) => s.setDefaultFontFamily)
  const setIsExporting = useProjectStore((s) => s.setIsExporting)
  const widgets = useWidgetStore((s) => s.widgets)
  const selectedWidgetIds = useWidgetStore((s) => s.selectedIds)
  const loadWidgets = useWidgetStore((s) => s.loadWidgets)
  const resetWidgets = useWidgetStore((s) => s.reset)
  const undo = useWidgetStore((s) => s.undo)
  const redo = useWidgetStore((s) => s.redo)
  const canUndo = useWidgetStore((s) => s.canUndo)
  const canRedo = useWidgetStore((s) => s.canRedo)
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle')
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<ReturnType<typeof projectSnapshot> | null>(null)
  const dirty = !!imported && (!saved || projectSnapshot().some((value, i) => value !== saved[i]))
  useEffect(() => {
    if (!dirty) return
    const prevent = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', prevent)
    return () => window.removeEventListener('beforeunload', prevent)
  }, [dirty])
  const [importProgress, setImportProgress] = useState<ImportProgress | null>(null)
  const [exportState, setExportState] = useState<
    | { phase: 'idle' }
    | { phase: 'exporting'; done: number; total: number }
    | { phase: 'done'; path: string }
    | { phase: 'cancelled' }
    | { phase: 'error'; message: string }
  >({ phase: 'idle' })
  // Set by the onExportCancelled listener the instant the main process confirms ffmpeg was killed --
  // read right after handleExport/handleExportBestLap's own await resolves, so their normal
  // `path ? done : idle` outcome doesn't clobber the 'cancelled' state a beat later, and so a
  // cancelled export doesn't fire the "export complete" OS notification.
  const wasCancelledRef = useRef(false)
  const [cancelRequested, setCancelRequested] = useState(false)
  const [exportEncoderLabel, setExportEncoderLabel] = useState<string | null>(null)
  // SOURCE_QUALITY_PRESET_ID is a UI-only sentinel, not a real preset id -- selecting it means
  // "no delivery preset," so window.api.exportVideo gets undefined and behaves exactly as before
  // this control existed (native resolution, quality-based CRF encode).
  const [exportPresetId, setExportPresetId] = useState<string>(SOURCE_QUALITY_PRESET_ID)
  const [exportFormat, setExportFormat] = useState<ExportFormat>('video')
  const [overlayScope, setOverlayScope] = useState<'all' | 'selected'>('all')
  const [renderWorkers, setRenderWorkers] = useState<RenderWorkerCount>(() => {
    try {
      const saved = renderWorkerCountSchema.safeParse(Number(localStorage.getItem(RENDER_WORKERS_KEY)))
      return saved.success ? saved.data : DEFAULT_RENDER_WORKERS
    } catch { return DEFAULT_RENDER_WORKERS }
  })
  useEffect(() => {
    try { localStorage.setItem(RENDER_WORKERS_KEY, String(renderWorkers)) } catch { /* Export remains available if preferences cannot be saved. */ }
  }, [renderWorkers])
  const overlayRequest = { format: exportFormat, renderWorkers, widgetIds: exportFormat !== 'video' && overlayScope === 'selected' ? selectedWidgetIds : undefined }
  const hasEmptyOverlaySelection = exportFormat !== 'video' && overlayScope === 'selected' && selectedWidgetIds.length === 0
  // Shown in the Export Best Lap panel so which preset it'll use isn't a silent, easy-to-miss
  // dependency on the toolbar dropdown -- especially now that dropdown lives one File-menu click
  // away rather than always visible.
  const activePresetLabel = exportFormat === 'qtrle' ? t("Transparent MOV (Animation)") : exportFormat === 'prores4444' ? t("Transparent MOV (ProRes 4444)") : exportPresetId === SOURCE_QUALITY_PRESET_ID ? t("Source quality") : (findDeliveryPreset(exportPresetId)?.label ?? t("Source quality"))
  // A real user's GoPro 5.3K (5312x2988) source crashed "Source quality" export outright (Electron's
  // "reply was never sent" -- the main process itself dying mid-export, not a hang); switching to a
  // preset that downscales below 4K fixed it for them. Root cause not pinned down (no way to
  // reproduce/profile a native-canvas crash without the actual failing hardware) -- warn rather than
  // block, since plenty of machines may export a very high native resolution just fine.
  const referenceVideo = imported?.clips[0]?.video ?? null
  const isVeryHighResSource = !!referenceVideo && (referenceVideo.width > 3840 || referenceVideo.height > 2160)
  const [autosaveAvailable, setAutosaveAvailable] = useState(false)
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>([])
  const [changelog, setChangelog] = useState('')
  const [showWhatsNew, setShowWhatsNew] = useState(false)
  const [showProjectSettings, setShowProjectSettings] = useState(false)
  const [showShortcutsHelp, setShowShortcutsHelp] = useState(false)
  const systemFonts = useFontStore((s) => s.systemFonts)
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null)
  const [canUpdateInApp, setCanUpdateInApp] = useState(false)
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>({ phase: 'idle' })

  const refreshRecentProjects = (): void => {
    window.api.listRecentProjects().then(setRecentProjects)
  }

  useEffect(() => {
    refreshRecentProjects()
  }, [])

  // Auto-shows once per new version (tracked in localStorage, not anything server-side -- this is
  // a purely local, offline app) -- the changelog itself is only fetched once here and reused by
  // the manually-triggered "What's New" button too, rather than every open re-reading the file.
  useEffect(() => {
    Promise.all([window.api.getAppVersion(), window.api.getChangelog()]).then(([version, text]) => {
      setChangelog(text)
      const lastSeen = localStorage.getItem(LAST_SEEN_VERSION_KEY)
      if (lastSeen !== version) {
        setShowWhatsNew(true)
        localStorage.setItem(LAST_SEEN_VERSION_KEY, version)
      }
    })
  }, [])

  // The one deliberate network call in an otherwise fully offline/local app -- checked once per
  // launch against GitHub's latest-release API, never blocking anything and never surfacing an
  // error if it fails (no internet, GitHub unreachable, rate-limited); see checkForUpdate's own
  // "never throw" contract. Suppressed per-version (not just per-session) once dismissed, the same
  // way the What's New modal tracks LAST_SEEN_VERSION_KEY, so closing it doesn't nag again on every
  // relaunch until an actually newer release ships.
  useEffect(() => {
    window.api.checkForUpdate().then((result) => {
      if (!result || !result.updateAvailable) return
      if (localStorage.getItem(DISMISSED_UPDATE_VERSION_KEY) === result.latestVersion) return
      setUpdateInfo(result)
    })
  }, [])

  // False on macOS -- Squirrel.Mac (Electron's own auto-updater mechanism there) requires the app be
  // code-signed to replace itself, and this project has no Apple Developer ID. See main/app/updater.ts.
  useEffect(() => {
    window.api.isInAppUpdateSupported().then(setCanUpdateInApp)
  }, [])

  function handleStartUpdate(): void {
    setUpdatePhase({ phase: 'downloading', percent: 0 })
    window.api.startUpdate()
  }

  function handleRestartAndInstall(): void {
    window.api.quitAndInstallUpdate()
  }

  useEffect(() => {
    return window.api.onUpdateProgress((percent) => {
      setUpdatePhase({ phase: 'downloading', percent })
    })
  }, [])

  useEffect(() => {
    return window.api.onUpdateDownloaded(() => {
      setUpdatePhase({ phase: 'downloaded' })
    })
  }, [])

  useEffect(() => {
    return window.api.onUpdateError((message) => {
      setUpdatePhase({ phase: 'error', message })
    })
  }, [])

  // Loaded once at startup so the global font picker (Project Settings modal) and every widget's own
  // per-widget font dropdown share the same list without each triggering its own IPC round trip.
  const loadSystemFonts = useFontStore((s) => s.loadSystemFonts)
  useEffect(() => {
    loadSystemFonts()
  }, [loadSystemFonts])

  function dismissUpdateNotice(): void {
    if (updateInfo) localStorage.setItem(DISMISSED_UPDATE_VERSION_KEY, updateInfo.latestVersion)
    setUpdateInfo(null)
    setUpdatePhase({ phase: 'idle' })
  }

  useEffect(() => {
    return window.api.onExportProgress(({ done, total }) => {
      setExportState({ phase: 'exporting', done, total })
    })
  }, [])

  useEffect(() => {
    return window.api.onExportCancelled(() => {
      wasCancelledRef.current = true
      setExportState({ phase: 'cancelled' })
    })
  }, [])

  // "?" opens the shortcuts/getting-started panel, matching the convention plenty of other apps
  // (Slack, Gmail, Figma...) already use -- skipped while a text/select input has focus so it
  // doesn't fire while actually typing a literal "?" into e.g. the layout-name field.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== '?') return
      const target = e.target as HTMLElement | null
      if (target && EDITABLE_TAGS.has(target.tagName)) return
      e.preventDefault()
      setShowShortcutsHelp((v) => !v)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Checked once at launch, not continuously -- an autosave only matters for recovering from a
  // crash/force-quit on the PREVIOUS run; once this session has its own imported project (or the
  // user dismisses it), it's no longer relevant until the next relaunch.
  useEffect(() => {
    window.api.hasAutosave().then(setAutosaveAvailable)
  }, [])

  // Paired with the crash-diagnostics logging in main/index.ts: a renderer/GPU crash mid-session
  // shouldn't also silently lose whatever hasn't been manually saved to a real .gpo file. Runs on a
  // fixed wall-clock timer, not debounced off every edit -- the telemetry cache can be several MB
  // for a long session, so writing it on every widget tweak would be wasteful I/O for a
  // just-in-case safety net, not a feature the user is actively watching. Latest state is read via
  // a ref (updated every render) rather than closed over directly, so the interval itself is set up
  // ONCE and actually fires every 60s of wall-clock time -- putting these fast-changing values in
  // this effect's own deps would tear down and restart the timer on every single edit, and a user
  // who never pauses editing for a full 60s would never get an autosave at all.
  const latestAutosaveInputRef = useRef({
    imported,
    widgets,
    startFinish,
    startFinishRadiusM,

    sectorTiming, corners, reference,

    excludedLaps,
    crossingAdjustmentsMs,
    ignoredCrossings,
    trimStartMs,
    trimEndMs,
    defaultFontFamily
  })
  latestAutosaveInputRef.current = {
    imported,
    widgets,
    startFinish,
    startFinishRadiusM,

    sectorTiming, corners, reference,

    excludedLaps,
    crossingAdjustmentsMs,
    ignoredCrossings,
    trimStartMs,
    trimEndMs,
    defaultFontFamily
  }
  useEffect(() => {
    const AUTOSAVE_INTERVAL_MS = 60_000
    const interval = setInterval(() => {
      const current = latestAutosaveInputRef.current
      if (!current.imported) return
      const payload: ProjectPayload = { ...current, imported: current.imported }
      window.api.saveAutosave(payload).catch((err) => {
        console.error('[autosave] failed:', err)
      })
    }, AUTOSAVE_INTERVAL_MS)
    return () => clearInterval(interval)
  }, [])

  useEffect(() => {
    return window.api.onExportEncoder(({ label }) => setExportEncoderLabel(label))
  }, [])

  useEffect(() => {
    return window.api.onImportProgress((progress) => {
      setImportProgress(progress)
    })
  }, [])

  async function handleImport(external = false): Promise<void> {
    setError(null)
    if (dirty && !window.confirm(t('Discard unsaved project changes?'))) return
    const filePaths = await window.api.pickVideoFiles()
    if (filePaths.length === 0) return

    setStatus('loading')
    setImportProgress({ phase: 'extracting', fraction: 0, clipIndex: 0, totalClips: filePaths.length })
    try {
      const result = await window.api.importVideo(filePaths, external)
      setShowSources(external)
      setImported(result)
      resetWidgets()
      setStatus('idle')
    } catch (err) {
      console.error('[telemetry] import failed:', err)
      setError(err instanceof Error ? err.message : String(err))
      setStatus('error')
    } finally {
      setImportProgress(null)
    }
  }

  async function handleAddClips(): Promise<void> {
    if (!imported) return
    setError(null)
    const filePaths = await window.api.pickVideoFiles()
    if (filePaths.length === 0) return

    setStatus('loading')
    setImportProgress({ phase: 'extracting', fraction: 0, clipIndex: imported.clips.length, totalClips: imported.clips.length + filePaths.length })
    try {
      const result = await window.api.addClips(imported, filePaths)
      updateImportedClips(result)
      setStatus('idle')
    } catch (err) {
      console.error('[telemetry] add clips failed:', err)
      setError(err instanceof Error ? err.message : String(err))
      setStatus('error')
    } finally {
      setImportProgress(null)
    }
  }

  async function handleOpenProject(): Promise<void> {
    setError(null)
    if (dirty && !window.confirm(t('Discard unsaved project changes?'))) return
    setStatus('loading')
    try {
      const project = await window.api.loadProject()
      if (!project) {
        setStatus('idle')
        return
      }
      setImported(project.imported)
      loadWidgets(project.widgets)
      setStartFinish(project.startFinish)
      setStartFinishRadiusM(project.startFinishRadiusM)

      setCorners(project.corners ?? [])
      setSectorTiming(project.sectorTiming ?? { s1: null, s2: null })
      useProjectStore.setState({ reference: project.reference })

      setExcludedLaps(project.excludedLaps ?? {})
      setCrossingAdjustmentsMs(project.crossingAdjustmentsMs)
      setIgnoredCrossings(project.ignoredCrossings)
      setTrim(project.trimStartMs, project.trimEndMs)
      setDefaultFontFamily(project.defaultFontFamily)
      setSaved(projectSnapshot())
      setStatus('idle')
      refreshRecentProjects()
    } catch (err) {
      console.error('[project] load failed:', err)
      setError(err instanceof Error ? err.message : String(err))
      setStatus('error')
    }
  }

  async function handleOpenRecentProject(projectPath: string): Promise<void> {
    setError(null)
    if (dirty && !window.confirm(t('Discard unsaved project changes?'))) return
    setStatus('loading')
    try {
      const project = await window.api.loadProjectFromPath(projectPath)
      setImported(project.imported)
      loadWidgets(project.widgets)
      setStartFinish(project.startFinish)
      setStartFinishRadiusM(project.startFinishRadiusM)

      setCorners(project.corners ?? [])
      setSectorTiming(project.sectorTiming ?? { s1: null, s2: null })
      useProjectStore.setState({ reference: project.reference })

      setExcludedLaps(project.excludedLaps ?? {})
      setCrossingAdjustmentsMs(project.crossingAdjustmentsMs)
      setIgnoredCrossings(project.ignoredCrossings)
      setTrim(project.trimStartMs, project.trimEndMs)
      setDefaultFontFamily(project.defaultFontFamily)
      setSaved(projectSnapshot())
      setStatus('idle')
    } catch (err) {
      console.error('[project] recent-project load failed:', err)
      setError(err instanceof Error ? err.message : String(err))
      setStatus('error')
      refreshRecentProjects() // the stale entry was dropped on the main side -- reflect that here too
    }
  }

  async function handleRecoverAutosave(): Promise<void> {
    setError(null)
    setStatus('loading')
    try {
      const project = await window.api.loadAutosave()
      if (!project) {
        setAutosaveAvailable(false)
        setStatus('idle')
        return
      }
      setImported(project.imported)
      loadWidgets(project.widgets)
      setStartFinish(project.startFinish)
      setStartFinishRadiusM(project.startFinishRadiusM)

      setCorners(project.corners ?? [])
      setSectorTiming(project.sectorTiming ?? { s1: null, s2: null })
      useProjectStore.setState({ reference: project.reference })

      setExcludedLaps(project.excludedLaps ?? {})
      setCrossingAdjustmentsMs(project.crossingAdjustmentsMs)
      setIgnoredCrossings(project.ignoredCrossings)
      setTrim(project.trimStartMs, project.trimEndMs)
      setDefaultFontFamily(project.defaultFontFamily)
      setAutosaveAvailable(false)
      setStatus('idle')
    } catch (err) {
      console.error('[autosave] recovery failed:', err)
      setError(err instanceof Error ? err.message : String(err))
      setStatus('error')
    }
  }

  function handleDismissAutosave(): void {
    setAutosaveAvailable(false)
    window.api.clearAutosave().catch((err) => console.error('[autosave] failed to clear:', err))
  }

  async function handleSaveProject(): Promise<void> {
    if (!imported) return
    setError(null)
    try {
      const writing = projectSnapshot()
      const path = await window.api.saveProject({
        imported,
        widgets,
        startFinish,
        startFinishRadiusM,

        sectorTiming, corners, reference,

        excludedLaps,
        crossingAdjustmentsMs,
        ignoredCrossings,
        trimStartMs,
        trimEndMs,
        defaultFontFamily
      })
      if (path) {
        setStatus('idle')
        if (writing[0] === useProjectStore.getState().projectGeneration) setSaved(writing)
        refreshRecentProjects()
      }
    } catch (err) {
      console.error('[project] save failed:', err)
      setStatus('error')
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleExport(): Promise<void> {
    if (!imported || widgets.length === 0) return
    setExportEncoderLabel(null)
    setExportState({ phase: 'exporting', done: 0, total: 1 })
    setIsExporting(true)
    wasCancelledRef.current = false
    setCancelRequested(false)
    try {
      const path = await window.api.exportVideo(
        { imported, widgets, startFinish, startFinishRadiusM, sectorTiming, corners, reference, excludedLaps, crossingAdjustmentsMs, ignoredCrossings, trimStartMs, trimEndMs, defaultFontFamily },
        exportPresetId === SOURCE_QUALITY_PRESET_ID ? undefined : exportPresetId,
        overlayRequest
      )
      if (wasCancelledRef.current) return
      setExportState(path ? { phase: 'done', path } : { phase: 'idle' })
      notifyExportComplete(true)
    } catch (err) {
      if (wasCancelledRef.current) return
      console.error('[export] failed:', err)
      const message = err instanceof Error ? err.message : String(err)
      setExportState({ phase: 'error', message })
      notifyExportComplete(false, translatedError(message))
    } finally {
      setIsExporting(false)
    }
  }

  // The session's single fastest completed lap -- only needs the crossings array (not a full
  // TelemetrySampler), recomputed only when the telemetry/start-finish point actually change.
  const fastestLap = useMemo(() => {
    if (!imported || !startFinish) return null
    const detected = detectLapTiming(imported.telemetry.samples, startFinish, startFinishRadiusM, crossingAdjustmentsMs, ignoredCrossings, excludedLaps)
    return fastestLapRange(detected.crossings, imported.telemetry.samples, detected.excludedLapNumbers)
  }, [imported, startFinish, startFinishRadiusM, crossingAdjustmentsMs, ignoredCrossings, excludedLaps])

  const [showBestLapExportForm, setShowBestLapExportForm] = useState(false)
  const [bestLapPaddingBeforeSec, setBestLapPaddingBeforeSec] = useState(5)
  const [bestLapPaddingAfterSec, setBestLapPaddingAfterSec] = useState(5)
  // Share the padded start between the request and the HUD alignment instructions.
  const bestLapTrimStartMs = fastestLap ? Math.max(0, fastestLap.startCts - bestLapPaddingBeforeSec * 1000) : null

  // Exports just the fastest lap (plus configurable padding) as its own clip -- builds a ProjectPayload
  // with an OVERRIDDEN trim range for this one export only, never touching the user's actual saved
  // trim, same "one-shot payload, no mutation" approach as any other export.
  async function handleExportBestLap(): Promise<void> {
    if (!imported || widgets.length === 0 || !fastestLap || bestLapTrimStartMs === null) return
    const totalDurationMs = imported.telemetry.videoDurationMs
    const clipTrimStartMs = bestLapTrimStartMs
    const clipTrimEndMs = Math.min(totalDurationMs, fastestLap.endCts + bestLapPaddingAfterSec * 1000)
    setShowBestLapExportForm(false)
    setExportEncoderLabel(null)
    setExportState({ phase: 'exporting', done: 0, total: 1 })
    setIsExporting(true)
    wasCancelledRef.current = false
    setCancelRequested(false)
    try {
      const path = await window.api.exportVideo(
        {
          imported,
          widgets,
          startFinish,
          startFinishRadiusM,

          sectorTiming, corners, reference,

          excludedLaps,
          crossingAdjustmentsMs,
          ignoredCrossings,
          trimStartMs: clipTrimStartMs,
          trimEndMs: clipTrimEndMs,
          defaultFontFamily
        },
        exportPresetId === SOURCE_QUALITY_PRESET_ID ? undefined : exportPresetId,
        overlayRequest
      )
      if (wasCancelledRef.current) return
      setExportState(path ? { phase: 'done', path } : { phase: 'idle' })
      notifyExportComplete(true)
    } catch (err) {
      if (wasCancelledRef.current) return
      console.error('[export best lap] failed:', err)
      const message = err instanceof Error ? err.message : String(err)
      setExportState({ phase: 'error', message })
      notifyExportComplete(false, translatedError(message))
    } finally {
      setIsExporting(false)
    }
  }

  function handleCancelExport(): void {
    setCancelRequested(true)
    window.api.cancelExport().catch((err) => {
      setCancelRequested(false)
      console.error('[export] cancel request failed:', err)
    })
  }

  const isExporting = exportState.phase === 'exporting'

  if (imported) {
    return (
      <div className="app-root">
        {showSources && <Sources imported={imported} close={() => setShowSources(false)} apply={(next, timingChanged) => {
          if (timingChanged) {
            const edits = [crossingAdjustmentsMs, ignoredCrossings, excludedLaps].some(m => Object.keys(m).length)
            if (edits && !window.confirm(t('Changing the GPS timeline will clear manual lap adjustments and exclusions. Continue?'))) return
            replaceGpsSource(next)
          } else {
            updateImportedClips(next)
          }
          setError(null)
          setStatus('idle')
          setShowSources(false)
        }} />}
        <header className="toolbar">
          <div className="app-shell__brand app-shell__brand--compact">
            <span className="app-shell__dot" />
            Telemetry Studio
          </div>
          <div className="toolbar__actions">
            {languages}
            <button className="import-button import-button--ghost" title={t('View and align telemetry')}
              disabled={isExporting || status === 'loading'} onClick={() => {
                document.querySelector('video')?.pause()
                setShowSources(true)
              }}>{t('Sources')}</button>
            {reference && <ReferenceStatus />}
            {imported && <span className="toolbar__saved-hint">{dirty ? t("Unsaved") : t("Saved")}</span>}
            <button
              className="import-button import-button--ghost"
              onClick={() => setShowShortcutsHelp(true)}
              title={t("Keyboard shortcuts & getting started (?)")}
              aria-label={t("Keyboard shortcuts and getting started")}
            >
              ?
            </button>
            <button
              className="import-button import-button--ghost"
              onClick={undo}
              disabled={!canUndo || isExporting}
              title={t("Undo (Ctrl+Z)")}
            >{t("Undo")}</button>
            <button
              className="import-button import-button--ghost"
              onClick={redo}
              disabled={!canRedo || isExporting}
              title={t("Redo (Ctrl+Shift+Z)")}
            >{t("Redo")}</button>
            <ToolbarMenu label={t("File")} disabled={isExporting}>
              {(closeMenu) => (
                <>
                  <button
                    className="toolbar-menu__item"
                    onClick={() => {
                      handleSaveProject()
                      closeMenu()
                    }}
                  >{t("Save Project")}</button>
                  <button
                    className="toolbar-menu__item"
                    onClick={() => {
                      handleOpenProject()
                      closeMenu()
                    }}
                    disabled={status === 'loading'}
                  >{t("Open Project")}</button>
                  <button
                    className="toolbar-menu__item"
                    onClick={() => {
                      handleAddClips()
                      closeMenu()
                    }}
                    disabled={status === 'loading'}
                    title={t("Append more clips to the end of this timeline")}
                  >{t("+ Add Clip")}</button>
                  <button className="toolbar-menu__item" disabled={status === 'loading'}
                    onClick={() => { handleImport(true); closeMenu() }}>{t('Video + VBO')}</button>
                  <button
                    className="toolbar-menu__item"
                    onClick={() => {
                      handleImport()
                      closeMenu()
                    }}
                    disabled={status === 'loading'}
                  >
                    {status === 'loading' ? t("Importing…") : t("Import different clip(s)")}
                  </button>
                  <button
                    className="toolbar-menu__item"
                    onClick={() => {
                      setShowBestLapExportForm((v) => !v)
                      closeMenu()
                    }}
                    disabled={widgets.length === 0 || !fastestLap || hasEmptyOverlaySelection}
                    title={
                      !fastestLap
                        ? t("No completed lap yet -- set a start/finish line and complete at least one lap")
                        : `${t("Export Best Lap")} (${t("Lap")} ${fastestLap.lapNumber})`
                    }
                  >{t("🏁 Export Best Lap…")}</button>
                  <button
                    className="toolbar-menu__item"
                    onClick={() => {
                      setShowProjectSettings(true)
                      closeMenu()
                    }}
                  >{t("Project Settings…")}</button>
                  <label className="toolbar-menu__field">
                    <span>{t("Export rendering")}</span>
                    <select aria-label={t("Export render workers")} value={renderWorkers} disabled={isExporting}
                      onChange={(e) => setRenderWorkers(renderWorkerCountSchema.parse(Number(e.target.value)))}>
                      <option value={1}>{t("1 worker · lower memory")}</option>
                      <option value={2}>{t("2 workers")}</option>
                      <option value={3}>{t("3 workers")}</option>
                      <option value={4}>{t("4 workers · higher memory")}</option>
                    </select>
                  </label>
                  <button
                    className="toolbar-menu__item"
                    onClick={() => {
                      setShowWhatsNew(true)
                      closeMenu()
                    }}
                  >{t("What's New")}</button>
                </>
              )}
            </ToolbarMenu>
            <select className="export-preset-select" aria-label={t("Export content")} value={exportFormat} onChange={(e) => setExportFormat(e.target.value as ExportFormat)} disabled={isExporting}>
              <option value="video">{t("Video + HUD (MP4)")}</option>
              <option value="qtrle">{t("Transparent HUD (MOV Animation)")}</option>
              <option value="prores4444">{t("Transparent HUD (ProRes 4444)")}</option>
            </select>
            {exportFormat !== 'video' && <select className="export-preset-select" aria-label={t("HUD export selection")} value={overlayScope} onChange={(e) => setOverlayScope(e.target.value as 'all' | 'selected')} disabled={isExporting}>
              <option value="all">{t("All widgets")}</option><option value="selected">{t("Selected widgets (")}{selectedWidgetIds.length})</option>
            </select>}
            <select
              className="export-preset-select"
              value={exportPresetId}
              onChange={(e) => setExportPresetId(e.target.value)}
              disabled={isExporting || exportFormat !== 'video'}
              title={t("Delivery preset -- resolution/bitrate bundled for a specific platform. Source quality keeps the video at its native resolution.")}
            >
              <option value={SOURCE_QUALITY_PRESET_ID}>{t("Source quality")}</option>
              {DELIVERY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id} title={preset.description}>
                  {preset.label}
                </option>
              ))}
            </select>
            <button
              className="import-button"
              onClick={handleExport}
              disabled={isExporting || widgets.length === 0 || hasEmptyOverlaySelection}
              title={widgets.length === 0 ? t("Add at least one widget before exporting") : undefined}
            >
              {isExporting ? t("Exporting…") : exportFormat === 'video' ? t("Export Video") : t("Export HUD")}
            </button>
          </div>
        </header>
        {exportFormat !== 'video' && <div className="export-banner">{t("Transparent HUD only, at source size and frame rate, without audio.")}{' '}{t("Trim-range export: place it above the original video at")} {formatTime(trimStartMs, true)}.{' '}
          {bestLapTrimStartMs !== null && <>{t("Export Best Lap: place it at")} {formatTime(bestLapTrimStartMs, true)} {t("(lap start minus")} {bestLapPaddingBeforeSec} {t("s leading padding, clamped to the sequence start).")}{' '}
          </>}{t("Grade the video separately and keep both layers aligned when cutting or retiming. SDR graphics; check colour management for HDR projects.")}</div>}
        {exportFormat === 'video' && isVeryHighResSource && exportPresetId === SOURCE_QUALITY_PRESET_ID && referenceVideo && (
          <div className="export-banner export-banner--warning">{t("This clip's native resolution (")}{referenceVideo.width}{t("x")}{referenceVideo.height}{t(") is unusually high and has caused Export to crash on some systems. If Export fails, try a delivery preset instead of Source quality.")}<button className="export-banner__cancel" onClick={() => setExportPresetId('youtube-4k')}>{t("Switch to YouTube (4K)")}</button>
          </div>
        )}
        {showBestLapExportForm && fastestLap && (
          <div className="best-lap-export-form">
            <span>{t("Export Lap")} {fastestLap.lapNumber} ({formatTime(fastestLap.timeMs, true)}{t(") using")}{' '}
              <strong>{activePresetLabel}</strong>{t(", with")}</span>
            <label className="best-lap-export-form__field">
              <input
                type="number"
                min={0}
                max={60}
                step={1}
                value={bestLapPaddingBeforeSec}
                onChange={(e) => setBestLapPaddingBeforeSec(Math.max(0, Number(e.target.value)))}
              />
              <span>{t("s before")}</span>
            </label>
            <label className="best-lap-export-form__field">
              <input
                type="number"
                min={0}
                max={60}
                step={1}
                value={bestLapPaddingAfterSec}
                onChange={(e) => setBestLapPaddingAfterSec(Math.max(0, Number(e.target.value)))}
              />
              <span>{t("s after")}</span>
            </label>
            <button className="import-button" onClick={handleExportBestLap} disabled={isExporting || hasEmptyOverlaySelection}>{t("Export")}</button>
            <button className="import-button import-button--ghost" onClick={() => setShowBestLapExportForm(false)}>{t("Cancel")}</button>
          </div>
        )}
        {updateInfo && (
        <UpdateBanner
          info={updateInfo}
          canUpdateInApp={canUpdateInApp}
          updatePhase={updatePhase}
          onDismiss={dismissUpdateNotice}
          onStartUpdate={handleStartUpdate}
          onRestartAndInstall={handleRestartAndInstall}
        />
      )}
        {status === 'error' && <p className="app-shell__error toolbar__error">{error && translatedError(error)}</p>}
        {status === 'loading' && importProgress && <ImportProgressBanner progress={importProgress} />}
        {exportState.phase === 'exporting' && (
          <div className="export-banner">
            <div className="export-banner__bar">
              <div
                className="export-banner__fill"
                style={{ width: `${Math.round((exportState.done / Math.max(1, exportState.total)) * 100)}%` }}
              />
            </div>
            <span>{t("Exporting frame")} {exportState.done} / {exportState.total}
              {exportEncoderLabel ? ` · ${exportEncoderLabel}` : ''}
            </span>
            <button className="export-banner__cancel" onClick={handleCancelExport} disabled={cancelRequested}>
              {cancelRequested ? t("Cancelling…") : t("Cancel")}
            </button>
          </div>
        )}
        {exportState.phase === 'cancelled' && (
          <div className="export-banner export-banner--cancelled">{t("Export cancelled")}<button className="export-banner__dismiss" onClick={() => setExportState({ phase: 'idle' })}>
              ×
            </button>
          </div>
        )}
        {exportState.phase === 'done' && (
          <div className="export-banner export-banner--done">{t("Exported to")} {exportState.path}
            <button className="export-banner__dismiss" onClick={() => setExportState({ phase: 'idle' })}>
              ×
            </button>
          </div>
        )}
        {exportState.phase === 'error' && (
          <div className="export-banner export-banner--error">{t("Export failed:")} {translatedError(exportState.message)}
            <button className="export-banner__dismiss" onClick={() => setExportState({ phase: 'idle' })}>
              ×
            </button>
          </div>
        )}
        <Editor />
        <WhatsNewModal isOpen={showWhatsNew} changelog={changelog} onClose={() => setShowWhatsNew(false)} />
        <ProjectSettingsModal
          isOpen={showProjectSettings}
          defaultFontFamily={defaultFontFamily}
          systemFonts={systemFonts}
          onChangeDefaultFontFamily={setDefaultFontFamily}
          onClose={() => setShowProjectSettings(false)}
        />
        <ShortcutsHelpModal isOpen={showShortcutsHelp} onClose={() => setShowShortcutsHelp(false)} />
      </div>
    )
  }

  return (
    <div className="app-shell">
      <div className="app-shell__brand">
        <span className="app-shell__dot" />
        Telemetry Studio
      </div>

      <div className="home-language">{languages}</div>
      <div className="app-shell__actions">
        <button className="import-button" onClick={() => handleImport()} disabled={status === 'loading'}>
          {status === 'loading' ? t("Importing…") : t("Import GoPro Clip(s)")}
        </button>
        <button className="import-button import-button--ghost" onClick={() => handleImport(true)} disabled={status === 'loading'}>{t('Video + VBO')}</button>
        <button className="import-button import-button--ghost" onClick={handleOpenProject} disabled={status === 'loading'}>{t("Open Project")}</button>
        <button className="import-button import-button--ghost" onClick={() => setShowWhatsNew(true)}>{t("What's New")}</button>
        <button className="import-button import-button--ghost" onClick={() => setShowShortcutsHelp(true)}>{t("Shortcuts & Getting Started")}</button>
      </div>

      {updateInfo && (
        <UpdateBanner
          info={updateInfo}
          canUpdateInApp={canUpdateInApp}
          updatePhase={updatePhase}
          onDismiss={dismissUpdateNotice}
          onStartUpdate={handleStartUpdate}
          onRestartAndInstall={handleRestartAndInstall}
        />
      )}

      {autosaveAvailable && status !== 'loading' && (
        <div className="export-banner export-banner--done">{t("An autosaved session was found (likely from a crash or force-quit) — recover it?")}<button className="import-button import-button--ghost" onClick={handleRecoverAutosave}>{t("Recover")}</button>
          <button className="export-banner__dismiss" onClick={handleDismissAutosave} title={t("Discard the autosave")}>
            ×
          </button>
        </div>
      )}

      {status === 'loading' && importProgress && <ImportProgressBanner progress={importProgress} />}
      {status === 'error' && <p className="app-shell__error">{error && translatedError(error)}</p>}
      {status !== 'loading' && status !== 'error' && (
        <p className="app-shell__hint">{t("Import one or more GoPro clips (select all parts of a split recording at once) or open a saved project to get started.")}</p>
      )}

      {recentProjects.length > 0 && (
        <div className="recent-projects">
          <div className="recent-projects__header">{t("Recent Projects")}</div>
          <ul className="recent-projects__list">
            {recentProjects.map((p) => (
              <li key={p.path} className="recent-projects__item">
                <button
                  className="recent-projects__open"
                  onClick={() => handleOpenRecentProject(p.path)}
                  disabled={status === 'loading'}
                  title={p.path}
                >
                  {p.name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <WhatsNewModal isOpen={showWhatsNew} changelog={changelog} onClose={() => setShowWhatsNew(false)} />
      <ShortcutsHelpModal isOpen={showShortcutsHelp} onClose={() => setShowShortcutsHelp(false)} />
    </div>
  )
}

export default App
