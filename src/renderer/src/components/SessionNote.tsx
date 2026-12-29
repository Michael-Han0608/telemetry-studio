import { useEffect, useRef, useState } from 'react'
import { NOTE_LIMIT, sessionNotes, sessionNoteSchema, type BestRecord } from '@shared/project/bestHistory'
import { sessionId } from '@shared/project/sessions'
import { t } from '../i18n'

export type OpenNote = (record: BestRecord) => void

export function SessionNote({ record, open }: { record: BestRecord; open: OpenNote }) {
  return <div className="session-note">
    {record.note && <p dir="auto">{record.note}</p>}
    <button className="property-panel__add" onClick={() => open(record)}>
      {record.noteCandidates ? t('Review chapter notes') + ' · ' + record.noteCandidates.length
        : record.note ? t('Edit note') : t('Add note')}
    </button>
  </div>
}

// The parent keeps the row from when editing began, even if the list refreshes,
// the session is removed, or another window changes a field used by a filter.
export function SessionNoteDialog({ record, save, close, available = true, retry }: {
  record: Pick<BestRecord, 'projectName' | 'source' | 'sessionId' | 'trackName' | 'note' | 'noteCandidates'>
  save: (note: string | null) => boolean; close: () => void
  available?: boolean; retry?: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [draft, setDraft] = useState(() => sessionNotes(record).join('\n\n'))
  const [failed, setFailed] = useState(false)
  const parsed = sessionNoteSchema.safeParse(draft)
  const commit = (note: string | null) => {
    if (!available || failed) return
    if (save(note)) close()
    else setFailed(true)
  }
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector('textarea')?.focus()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className="note-dialog" aria-labelledby="note-title"
    onCancel={e => { e.preventDefault(); close() }} onKeyDown={e => e.stopPropagation()}>
    <strong id="note-title">{t('Session note')}</strong>
    <div>{record.projectName} · {sessionId(record).slice(0, 8)} · {record.trackName}</div>
    <small>{t('Stored on this device with the result. Removing the result also removes its note.')}</small>
    {record.noteCandidates && <div>
      {t('These chapters have different notes. Review the originals before saving one note.')}
      <ol>{record.noteCandidates.map((note, i) => <li key={i} dir="auto">{note}</li>)}</ol>
    </div>}
    <label className="field">
      <span>{t('Session note')} · {draft.trim().length} / {NOTE_LIMIT}</span>
      <textarea rows={6} dir="auto" value={draft} onChange={e => setDraft(e.target.value)} />
    </label>
    {draft && !parsed.success && <div className="sector-timing-error" role="alert">
      {t('Enter text within the limit. Use Delete note to clear an existing note.')}
    </div>}
    {!available && <div className="sector-timing-error" role="alert">
      {t('Cannot check the track library or results. Your draft is still here. Copy it or retry before saving.')}
      {retry && <button className="property-panel__add" onClick={retry}>{t('Retry')}</button>}
    </div>}
    {failed && <div className="sector-timing-error" role="alert">
      {t('Could not save. The result changed or storage is unavailable. Copy your draft and reopen the session.')}
    </div>}
    <div className="property-panel__add-row">
      {(record.note || record.noteCandidates) && <button className="property-panel__delete" disabled={!available || failed} onClick={() => {
        if (window.confirm(t('Delete all notes for this session from this device?'))) commit(null)
      }}>{t('Delete note')}</button>}
      <button className="property-panel__add" onClick={close}>{t('Cancel')}</button>
      <button className="property-panel__add" disabled={!available || failed || !parsed.success || parsed.data === record.note} onClick={() => {
        if (parsed.success && (!record.noteCandidates || window.confirm(t('Replace all chapter notes with this note?')))) commit(parsed.data)
      }}>{t('Save note')}</button>
    </div>
  </dialog>
}
