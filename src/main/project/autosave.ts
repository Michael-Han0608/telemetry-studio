import { existsSync } from 'fs'
import { backupPath, removeAutosave } from './snapshots'
import { app } from 'electron'
import { join } from 'path'

const AUTOSAVE_FILE_NAME = 'autosave.gpo'

/** Real location used by the IPC handlers; kept separate from the functions below (which all take
 *  an explicit path) so those can be unit tested against a temp file instead of needing to mock
 *  Electron's `app` module -- same shape as project/layoutPresets.ts's defaultLayoutPresetsFilePath.
 *  Paired with the crash-diagnostics logging in main/index.ts -- a renderer/GPU crash mid-session
 *  shouldn't also silently lose whatever hasn't been manually saved to a real .gpo file yet. */
export function autosaveProjectPath(): string {
  return join(app.getPath('userData'), AUTOSAVE_FILE_NAME)
}

export function hasAutosave(filePath: string): boolean {
  return existsSync(filePath) || existsSync(backupPath(filePath))
}

export async function clearAutosave(filePath: string): Promise<void> {
  await removeAutosave(filePath)
}
