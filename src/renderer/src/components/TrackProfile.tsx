import { useMemo, useState } from 'react'
import type { Track } from '@shared/project/tracks'
import { measuredHeading, recognizeTrack } from '@shared/telemetry/trackRecognition'
import { circuitDirection } from '@shared/telemetry/trackDirection'
import { t } from '../i18n'
import { useProjectStore } from '../store/projectStore'
import { candidateTrack } from '../store/trackLibrary'

const venues = ['温榆河', '凯邦斯', '雷霆 V5', '长嘉', '后沙峪金港']

export function directionLabel(d: ReturnType<typeof circuitDirection>) {
  return t(d === 'clockwise' ? 'Clockwise' : d === 'counterclockwise' ? 'Counterclockwise' : 'Rotation unknown')
}

export function routeLabel(track: Track) {
  const { outline, profile } = track
  return [profile?.venue, profile?.layout, outline && directionLabel(circuitDirection(outline)),
    outline && outline.lengthM.toFixed(1) + ' m', profile?.pending && t('Pending confirmation')].filter(Boolean).join(' · ')
}

export function TrackPreview({ track }: { track: Track }) {
  const { outline, startFinish, startFinishRadiusM } = track
  if (!outline) return <small>{t('No saved GPS outline')}</small>
  const origin = outline.points[0]
  const pts = outline.points.map(p => [(p.lon - origin.lon) * Math.cos(origin.lat * Math.PI / 180), origin.lat - p.lat])
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1])
  const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys)
  const scale = Math.min(184 / w, 98 / h)
  const cx = Math.min(...xs) + w / 2, cy = Math.min(...ys) + h / 2
  const xy = pts.map(([x, y]) => [100 + (x - cx) * scale, 57 + (y - cy) * scale])
  return <div className="track-preview">
    {Number.isFinite(scale) && <svg viewBox="0 0 200 114" aria-hidden="true">
      <polygon points={xy.map(p => p.join(',')).join(' ')} stroke="#8abde6" strokeWidth="2" fill="none" />
      {[4, 36, 68, 100].map(i => {
        const [x, y] = xy[i], [a, b] = xy[i + 1]
        return <path key={i} fill="#fff" d="M-4 -3 L4 0 L-4 3 Z"
          transform={`translate(${x} ${y}) rotate(${Math.atan2(b-y, a-x)*180/Math.PI})`} />
      })}
      <circle cx={xy[0][0]} cy={xy[0][1]} r="3" fill="#ffc066" />
    </svg>}
    <strong>{routeLabel(track)}</strong>
    <small>{t('GPS heading at finish')} {measuredHeading(track, outline).toFixed(1)}° · {startFinishRadiusM} m · {t(startFinish.interpolate ? 'Interpolated crossing' : 'GPS sample')}</small>
    <small>{startFinish.lat.toFixed(7)}, {startFinish.lon.toFixed(7)} · {startFinish.headingDeg === undefined ? t('Auto') : t('Heading') + ' ' + startFinish.headingDeg.toFixed(1) + '°'}</small>
  </div>
}

export function TrackProfileEditor({ tracks, save }: { tracks: Track[]; save: (track: Track) => void }) {
  const [venue, setVenue] = useState('')
  const [layout, setLayout] = useState('')
  const [custom, setCustom] = useState('')
  const [auto, setAuto] = useState(false)
  const [confirmation, setConfirmation] = useState<Track>()
  const [open, setOpen] = useState(false)
  const imported = useProjectStore(s => s.imported)
  const startFinish = useProjectStore(s => s.startFinish)
  const startFinishRadiusM = useProjectStore(s => s.startFinishRadiusM)
  const sectorTiming = useProjectStore(s => s.sectorTiming)
  const crossingAdjustmentsMs = useProjectStore(s => s.crossingAdjustmentsMs)
  const ignoredCrossings = useProjectStore(s => s.ignoredCrossings)
  const excludedLaps = useProjectStore(s => s.excludedLaps)
  const corners = useProjectStore(s => s.corners)
  const candidate = useMemo(() => {
    if (!open || !imported || !venue) return null
    try {
      return candidateTrack({ imported, startFinish, startFinishRadiusM, sectorTiming, crossingAdjustmentsMs,
        ignoredCrossings, excludedLaps, corners }, auto)
    } catch { return null }
  }, [open, imported, venue, startFinish, startFinishRadiusM, sectorTiming, crossingAdjustmentsMs, ignoredCrossings, excludedLaps, corners, auto])
  const place = venue === 'custom' ? custom.trim() : venue
  const label = layout.trim()
  // Confirmation belongs to exactly the preview that was inspected. Changing
  // crossings, the line, sectors or GPS produces a new candidate and clears it.
  const canConfirm = candidate?.verified && place !== '后沙峪金港' && !!label
  const confirmed = !!candidate && candidate.track === confirmation
  const pending = !confirmed || !canConfirm
  const name = place + ' · ' + (label || t('Unclassified')) + ' · ' +
    (candidate ? directionLabel(circuitDirection(candidate.track.outline!)) + ' ' + candidate.track.outline!.lengthM.toFixed(1) + ' m' : '')
  const exists = tracks.some(track => track.name === name || (candidate && track.profile?.venue === place &&
    track.profile.layout === (label || t('Unclassified')) && JSON.stringify(track.outline) === JSON.stringify(candidate.track.outline)))
  function submit() {
    if (!candidate || !place || !imported || exists || name.length > 80) return
    const track = { ...candidate.track, name, profile: { venue: place, layout: label || t('Unclassified'), pending } }
    const match = recognizeTrack(imported.telemetry.samples, [{ ...track, profile: { ...track.profile, pending: false } }, ...tracks])
    // Confirmation of a label cannot turn a multi-match into a trusted layout.
    if (match.kind !== 'match' || match.name !== name) track.profile.pending = true
    const warning = track.profile.pending ? t('Save a pending candidate only? No automatic use or PB.') :
      t('Confirm this personal layout, travel direction and timing line on this device?')
    const ambiguous = match.kind === 'ambiguous' && tracks.length > 0
    if (!window.confirm([name, warning, ambiguous && t('Similar or uncertain routes can suspend matching and historical comparisons.')].filter(Boolean).join('\n'))) return
    save(track)
    setConfirmation(undefined)
  }
  return <details className="track-plans" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t('Personal layouts · 5 venues')}</summary>
    <small>{t('Open a recording from the venue. Check its GPS path and finish line. These are local measurements, not official layouts.')}</small>
    <label className="field"><span>{t('Venue')}</span>
      <select value={venue} onChange={e => { setVenue(e.target.value); setLayout(''); setConfirmation(undefined); setAuto(false) }}>
        <option value="">{t('Choose venue')}</option>
        {venues.map(v => <option key={v}>{v}</option>)}<option value="custom">{t('Other venue')}</option>
      </select>
    </label>
    {venue === 'custom' && <input maxLength={40} value={custom} aria-label={t('Venue')} onChange={e => { setCustom(e.target.value); setConfirmation(undefined) }} />}
    {venue && <>
      {place === '后沙峪金港' && <small className="sector-timing-error">{t('Keep both similar routes separate and pending until verified on site.')}</small>}
      {(sectorTiming.s1 || sectorTiming.s2) && <label><input type="checkbox" checked={auto} onChange={e => { setAuto(e.target.checked); setConfirmation(undefined) }} />
        {t('Use automatic sectors for this candidate only')}</label>}
      {!candidate ? <small>{t('Check the timing line, crossings and sector positions. No project edits were changed.')}</small> : <>
        <TrackPreview track={candidate.track} />
        <small>{candidate.laps} {t('complete timing curves')}</small>
        <label className="field"><span>{t('Local layout name')}</span>
          <input value={layout} maxLength={40} onChange={e => { setLayout(e.target.value); setConfirmation(undefined) }} />
        </label>
        {canConfirm ? <label><input type="checkbox" checked={confirmed}
          onChange={e => setConfirmation(e.target.checked ? candidate.track : undefined)} />{t('I verified this personal layout, direction and timing line')}</label>
          : <small>{t('Pending confirmation')}</small>}
        {exists && <small>{t('Name already used. Select the saved entry or choose a distinct label.')}</small>}
        {name.length > 80 && <small>{t('Shorten the venue or layout name.')}</small>}
        <button className="property-panel__add" disabled={!place || exists || name.length > 80} onClick={submit}>
          {t(pending ? 'Save pending candidate' : 'Save personal layout')}
        </button>
      </>}
    </>}
  </details>
}
