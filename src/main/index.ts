import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { openTrackDatabase } from './project/trackDatabase'
import type { VerifyBest } from './project/bestStore'
import { metadataOnly } from '../shared/project/bestHistory'
import { referenceStore } from './project/referenceStore'
import { listRecentProjects, defaultRecentProjectsFilePath } from './project/recentProjects'
import { Worker } from 'node:worker_threads'
import bestWorkerPath from './telemetry/bestWorker?modulePath'
import { join } from 'path'
import { appendFileSync } from 'fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { registerIpcHandlers } from './ipc/handlers'
import { clearPreviewCache } from './video/previewProxy'
import { registerVideoProtocolPrivilege, registerVideoProtocolHandler } from './video/videoProtocol'
import { chromiumFeaturesFor } from './app/chromiumFeatures'
import { registerUpdaterListeners } from './app/updater'

// Must be set before app.whenReady() -- see chromiumFeatures.ts for why these exist.
app.commandLine.appendSwitch('enable-features', chromiumFeaturesFor(process.platform).join(','))

registerVideoProtocolPrivilege()

const timingWorker = <T>(workerData: unknown) => new Promise<T>((resolve, reject) => {
  const worker = new Worker(bestWorkerPath, { workerData, execArgv: [] })
  worker.once('message', resolve)
  worker.once('error', reject)
  worker.once('exit', code => reject(new Error('Lap verification worker exited (' + code + ')')))
})

const verifyBest: VerifyBest = (input, tracks) => timingWorker({ input, tracks })

// A renderer or GPU-process crash (e.g. a driver-level TDR from sustained heavy canvas/video load)
// shows up to the user as a plain black window with zero explanation -- React's own ErrorBoundary
// can't catch it, since the whole process is gone, not just a component throwing. Logged to a file
// (not just console, which is invisible in a packaged build with no attached terminal) so a report
// of "it went black" comes with an actual reason next time.
function logCrash(line: string): void {
  const logPath = join(app.getPath('userData'), 'crash.log')
  try {
    appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`)
  } catch {
    // best-effort -- never let crash logging itself throw
  }
  console.error(line)
}

app.on('render-process-gone', (_event, _webContents, details) => {
  logCrash(`Renderer process gone: reason=${details.reason} exitCode=${details.exitCode}`)
})

app.on('child-process-gone', (_event, details) => {
  logCrash(`Child process gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode} name=${details.name ?? ''}`)
})

let uiChinese = false
ipcMain.on('ui:language', (_event, lang) => { uiChinese = lang === 'zh-CN' })

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0b0b0d',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  mainWindow.webContents.on('will-prevent-unload', event => {
    const zh = uiChinese
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning', message: zh ? '工程有未保存的更改，是否放弃并关闭？' : 'Discard unsaved project changes and close?',
      buttons: zh ? ['取消', '放弃更改'] : ['Cancel', 'Discard changes'], defaultId: 0, cancelId: 0
    })
    // Electron cancels the renderer's veto only on explicit discard.
    if (choice === 1) event.preventDefault()
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.telemetry-studio.app')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  let library: ReturnType<typeof openTrackDatabase> | undefined
  const tracks = () => library ??= openTrackDatabase(join(app.getPath('userData'), 'tracks.sqlite'))
  ipcMain.on('tracks:read', event => {
    try { event.returnValue = { raw: tracks().read() } } catch { event.returnValue = null }
  })
  ipcMain.on('tracks:replace', (event, previous, next) => {
    try {
      const written = typeof next === 'string' && (previous === null || typeof previous === 'string') &&
        tracks().replace(previous, next)
      event.returnValue = written
      if (written) for (const win of BrowserWindow.getAllWindows()) {
        if (win.webContents !== event.sender) win.webContents.send('tracks:changed')
        else win.webContents.send('bests:changed')
      }
    } catch { event.returnValue = false }
  })
  app.once('will-quit', () => library?.close())

  function bestsChanged(annotationsOnly = false) {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('bests:changed', annotationsOnly)
  }
  ipcMain.on('bests:read', (event, clips, raw, name) => {
    try { event.returnValue = tracks().bests.read(clips, raw, name) } catch { event.returnValue = null }
  })
  ipcMain.on('bests:edit', (event, previous, change) => {
    try {
      const ok = tracks().bests.edit(previous, change)
      event.returnValue = ok
      if (ok) bestsChanged(metadataOnly(change))
    } catch { event.returnValue = false }
  })

  registerVideoProtocolHandler()
  // Register the save immediately. SQLite orders verification across processes.
  const references = referenceStore(tracks,
    async () => (await listRecentProjects(defaultRecentProjectsFilePath())).map(r => r.path),
    (input, source, tracks) => timingWorker({ input, source, tracks }))
  registerIpcHandlers(async (path, payload, confirmRemoval) => {
    references.remember(path)
    let mediaConflict = false
    const ok = await tracks().bests.record(path, payload, verifyBest, () => { mediaConflict = true }, confirmRemoval)
    bestsChanged()
    return mediaConflict ? 'media' : ok
  }, references)
  registerUpdaterListeners()
  clearPreviewCache()
  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
