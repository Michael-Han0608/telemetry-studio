import { DatabaseSync } from 'node:sqlite'
import { openBestStore } from './bestStore'

// A single atomic SQLite compare-and-swap covers all windows and processes
// sharing the app profile. No lock is held while a user confirms a dialog.
export function openTrackDatabase(file: string) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout = 2000')
  db.exec('CREATE TABLE IF NOT EXISTS library (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)')
  const read = db.prepare('SELECT data FROM library WHERE id=1')
  const create = db.prepare('INSERT OR IGNORE INTO library VALUES(1, ?)')
  const update = db.prepare('UPDATE library SET data=? WHERE id=1 AND data=?')
  const readLibrary = () => (read.get()?.data as string | undefined) ?? null
  return {
    read: readLibrary,
    bests: openBestStore(db, readLibrary),
    replace(previous: string | null, next: string) {
      const result = previous === null ? create.run(next) : update.run(next, previous)
      return result.changes === 1
    },
    close: () => db.close()
  }
}
