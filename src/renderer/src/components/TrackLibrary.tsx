import { memo, useCallback, useState, useEffect, useRef } from 'react'
import type { TrackTimingModel } from '@shared/telemetry/trackTiming'
import { TrackSuggestion, useTrackRecognition } from './TrackSuggestion'
import { PersonalBests } from './PersonalBests'
import { t, useLanguage } from '../i18n'
import { useProjectStore } from '../store/projectStore'
import { TrackPreview, TrackProfileEditor } from './TrackProfile'
import { recognizeTrack } from '@shared/telemetry/trackRecognition'
import { canReplaceTrack, captureTrack, confirmLegacyUpgrade, planTrack, readTracks, writeTracks, type Track } from '../store/trackLibrary'

function loadLibrary() {
  try { return readTracks() } catch { return null }
}

export default memo(function TrackLibrary({ model }: { model: TrackTimingModel | null }) {
  const gates = model?.gates
  const corners = useProjectStore(s => s.corners)
  useLanguage()
  const details = useRef<HTMLDetailsElement>(null)
  const [library, setLibrary] = useState(loadLibrary)
  const recognition = useTrackRecognition(library?.tracks)
  const [name, setName] = useState('')
  const [selected, setSelected] = useState('')
  const [notice, setMessage] = useState<string | { timing: string }>('')
  const message = typeof notice === 'string' ? notice : notice.timing
  const track = library?.tracks.find(item => item.name === selected)

  // A restored crossing can invalidate a previous warning while the library stays open.
  useEffect(() => {
    setMessage(previous => typeof previous === 'string' ? previous : '')
  }, [model, corners])

  const refresh = useCallback(() => {
    const current = loadLibrary()
    if (current && current.raw === library?.raw) return true
    setLibrary(current)
    setSelected('')
    setMessage('Track library changed. Select the track again.')
    return false
  }, [library])

  useEffect(() => {
    const check = () => { refresh() }
    const unsubscribe = window.api.onTracksChanged(check)
    window.addEventListener('focus', check)
    return () => { unsubscribe(); window.removeEventListener('focus', check) }
  }, [refresh])

  function persist(tracks: Track[], next: string, notice: string) {
    if (!library) return
    try {
      setLibrary(writeTracks(library, tracks))
      setSelected(next)
      setName('')
      setMessage(notice)
    } catch {
      setLibrary(loadLibrary())
      setMessage('Could not save changes. Check the track list and available storage.')
    }
  }

  function save() {
    if (!library || !gates || !name.trim()) return
    let saved: Track
    try { saved = captureTrack(name, useProjectStore.getState(), gates, model.route) }
    catch { setMessage('Check the track name, coordinates and detection radius.'); return }
    const project = useProjectStore.getState()
    if (!project.imported) return
    const check = planTrack({ ...project, imported: project.imported }, saved)
    if (check.error) { setMessage({ timing: check.error }); return }
    const previous = library.tracks.find(item => item.name === saved.name)
    // Editing gates or corners under an existing local name must retain its classification.
    if (previous?.profile && !previous.profile.pending) saved.profile = previous.profile
    if (previous && !previous.outline) {
      const upgraded = confirmLegacyUpgrade({ ...project, imported: project.imported }, previous, saved, () =>
        window.confirm(t('Add this GPS outline to the old track? Confirm the layout and direction. Saved timing settings, sectors and corners will be kept.') + '\n' + previous.name))
      if (upgraded.kind === 'cancelled') return
      if (upgraded.kind === 'incompatible') {
        setMessage('The old timing settings or route do not match. Save under a new name.')
        return
      }
      saved = upgraded.track
    } else if (previous) {
      if (!canReplaceTrack(previous, saved)) {
        setMessage('Name already used. Select the saved entry or choose a distinct label.')
        return
      }
      if (!window.confirm(t('Replace this saved track?') + '\n' + saved.name)) return
    }
    const others = library.tracks.filter(item => item.name !== saved.name)
    persist([saved, ...others], saved.name, 'Track saved on this device.')
  }

  function confirmCandidate() {
    const { imported } = useProjectStore.getState()
    if (!library || !track?.profile?.pending || !track.outline || !imported || !refresh()) return
    const confirmed = { ...track, profile: { ...track.profile, pending: false } }
    const next = library.tracks.map(item => item === track ? confirmed : item)
    const match = recognizeTrack(imported.telemetry.samples, next)
    const state = useProjectStore.getState()
    if (match.kind !== 'match' || match.name !== track.name || planTrack({ ...state, imported }, confirmed).error) {
      setMessage('GPS does not uniquely verify this layout and direction. Keep this candidate pending.')
      return
    }
    if (!window.confirm(t('Confirm this personal layout, travel direction and timing line on this device?') + '\n' + track.name)) return
    persist(next, track.name, 'Track saved on this device.')
  }

  function apply() {
    const project = useProjectStore.getState()
    if (!project.imported || !track || !refresh()) return
    const plan = planTrack({ ...project, imported: project.imported }, track)
    if (plan.error !== undefined) { setMessage({ timing: plan.error }); return }
    if (plan.unchanged) { setMessage({ timing: 'These track settings are already applied.' }); return }
    if (recognition.result?.kind !== 'match' || recognition.match?.name !== track.name) {
      if (!window.confirm(t('Apply timing settings only? Manual selection cannot resolve GPS ambiguity or enable a PB.'))) return
    }
    if (plan.replacesLine || plan.clearsEdits) {
      const warning = plan.clearsEdits
        ? t('This changes the timing line and clears crossing corrections, ignored crossings and excluded laps. Continue?')
        : t('Replace the current timing line? Lap times may change.')
      if (!window.confirm(warning)) return
    }
    if (plan.replacesMarkers && !window.confirm(t('Replace the existing manual sector positions?'))) return
    if (plan.replacesCorners && !window.confirm(t('Replace the current corner regions?'))) return
    if (!refresh()) return
    useProjectStore.setState(plan.patch)
    setMessage('Track applied. Save the project to keep these settings.')
  }

  return <>
    {library && library.tracks.length > 0 && <TrackSuggestion {...recognition} select={value => {
      if (!refresh()) return
      setSelected(value)
      setMessage({ timing: 'Check the settings below before applying.' })
      if (details.current) details.current.open = true
    }} />}
    <details ref={details} className="track-library">
    <summary>{t('Track library')} {library && '(' + library.tracks.length + ')'}</summary>
    {!library ? <span role="alert" className="sector-timing-error">{t('The track library cannot be read. Stored data was left untouched.')}</span> : <>
      {library.tracks.length > 0 && <>
        <label className="field">
          <span>{t('Saved tracks')}</span>
          <select value={selected} onChange={e => { setSelected(e.target.value); setMessage('') }}>
            <option value="">{t('Select a track')}</option>
            {library.tracks.map(item => <option key={item.name} value={item.name}>{item.name}{item.profile?.pending && ' · ' + t('Pending confirmation')}</option>)}
          </select>
        </label>
        {track && <>
          {track.corners?.length && <span className="field__hint">{t('Corners')} · {track.corners.map(c => c.name).join(' · ')}</span>}
          <TrackPreview track={track} />
          {track.profile?.pending && <button className="property-panel__add" onClick={confirmCandidate}>{t('Verify this candidate')}</button>}
          <div className="property-panel__add-row">
            <button className="property-panel__add" disabled={track.profile?.pending} onClick={apply}>{t('Apply track')}</button>
            <button className="property-panel__delete" onClick={() => {
              if (window.confirm(t('Delete this saved track? Projects will keep their settings.') + '\n' + track.name))
                persist(library.tracks.filter(item => item !== track), '', 'Track deleted.')
            }}>{t('Delete track')}</button>
          </div>
        </>}
      </>}
      <span className="field__hint">{gates ? t('Save the line, fixed sectors and a simplified GPS outline locally. Lap edits stay in the project.') : t('Set a timing line and valid sectors on a complete lap to save a track.')}</span>
      <label className="field">
        <span>{t('Track name')}</span>
        <input type="text" maxLength={80} value={name} onChange={e => { setName(e.target.value); setMessage('') }}/>
      </label>
      <button className="property-panel__add" disabled={!gates || !name.trim()} onClick={save}>{t('Save current track')}</button>
      {message && <span className="field__hint" role="status">{t(message)}</span>}
      <TrackProfileEditor tracks={library.tracks} save={saved => {
        if (!refresh() || library.tracks.some(item => item.name === saved.name)) return
        persist([saved, ...library.tracks], saved.name, 'Track saved on this device.')
      }} />
    </>}
    </details>
    {/* Keep the editor mounted across failed reads. A null raw value is a valid empty library. */}
    <PersonalBests model={model} match={recognition.match} raw={library?.raw} retryLibrary={refresh}
      checking={!!library?.tracks.length && !recognition.result} />
  </>
})
