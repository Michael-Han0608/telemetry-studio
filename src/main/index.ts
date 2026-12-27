import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import { openTrackDatabase } from './project/trackDatabase'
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
      }
    } catch { event.returnValue = false }
  })
  app.once('will-quit', () => library?.close())

  registerVideoProtocolHandler()
  registerIpcHandlers()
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
