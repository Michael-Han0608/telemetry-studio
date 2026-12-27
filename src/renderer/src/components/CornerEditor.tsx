import { useEffect, useState } from 'react'
import { cornersSchema } from '@shared/project/schema'
import { createCorner, insideCorner, INVALID_CORNERS, resolveCorners, type CornerRegion } from '@shared/telemetry/corners'
import { trackDistanceAt, type TrackTimingModel } from '@shared/telemetry/trackTiming'
import { useProjectStore } from '../store/projectStore'
import { t, useLanguage } from '../i18n'

export default function CornerEditor({ model, regions }: {
  model: TrackTimingModel | null
  regions: CornerRegion[] | null
}) {
  useLanguage()
  const corners = useProjectStore(s => s.corners)
  const setCorners = useProjectStore(s => s.setCorners)
  const line = useProjectStore(s => s.startFinish)
  const time = useProjectStore(s => s.currentTimeMs)
  const distance = model && trackDistanceAt(model, time)
  const active = distance === null ? null : regions?.find(r => insideCorner(r, distance))
  const [editing, setEditing] = useState(-1)
  const [name, setName] = useState('')
  const [entry, setEntry] = useState('')
  const [exit, setExit] = useState('')
  const [wrap, setWrap] = useState(false)
  const [error, setError] = useState('')
  function reset() {
    setEditing(-1)
    setName('')
    setEntry('')
    setExit('')
    setWrap(false)
    setError('')
  }
  // Never apply distances typed against an obsolete route or list.
  useEffect(reset, [model, corners])
  let next = 1
  while (corners.some(c => c.name.toLowerCase() === 't' + next)) next++
  const suggested = 'T' + next
  const regionFor = (i: number) => regions?.find(r => r.name === corners[i]?.name)
  function edit(i: number) {
    const region = regionFor(i)
    setEditing(i)
    setName(corners[i].name)
    setEntry(region ? region.start.toFixed(2) : '')
    setExit(region ? region.end.toFixed(2) : '')
    setWrap(!!region && region.start > region.end)
    setError('')
  }
  function save() {
    if (!line || !model?.gates) return
    const old = regionFor(editing)
    const label = name.trim() || suggested
    const a = Number(entry), b = Number(exit)
    if (!entry || !exit || a === b || (a > b) !== wrap) {
      setError('Check entry and exit order. Enable crossing the finish only for a wraparound corner.')
      return
    }
    const unchanged = old && old.start.toFixed(2) === entry && old.end.toFixed(2) === exit
    const corner = unchanged ? { ...corners[editing], name: label } : createCorner(model, line, label, a, b)
    if (!corner) { setError('Use distances within the reference lap.'); return }
    const list = corners.slice()
    list[editing < 0 ? list.length : editing] = corner
    if (!cornersSchema.safeParse(list).success) { setError('Use unique names up to 16 characters and at most 64 corners.'); return }
    if (!resolveCorners(model, line, list)) { setError('Check corner locations. Leave at least 5 m per region and avoid overlaps.'); return }
    if (unchanged && label === old.name) reset()
    else setCorners(list)
  }
  const unresolved = corners.filter((_, i) => !regionFor(i))
  return <>
    {unresolved.length > 0 && <span role="status" className="sector-timing-error">
      {unresolved.map(c => c.name).join(', ')} · {t(INVALID_CORNERS)}
    </span>}
    <details className="track-library corner-editor">
      <summary>{t('Corners')} · {corners.length}{active && ' · ' + active.name}</summary>
      {corners.map((corner, i) => {
        const region = regionFor(i)
        return <div key={corner.name} className="corner-row">
          <strong className={active?.name === corner.name ? 'corner-active' : ''}>{corner.name}</strong>
          <span>{region ? region.start.toFixed(1) + ' → ' + region.end.toFixed(1) + ' m' : '—'}</span>
          <button disabled={!model?.gates} onClick={() => edit(i)}>{t('Edit')}</button>
          <button onClick={() => {
            if (window.confirm(t('Delete this corner?') + '\n' + corner.name)) setCorners(corners.filter((_, index) => index !== i))
          }}>{t('Delete')}</button>
        </div>
      })}
      {!model?.gates ? <span className="field__hint">{t('Set a valid timing line and sectors to define corners.')}</span> : <>
        <span className="field__hint">{t('Pause at entry and exit or enter distances from the finish line.')} {distance === null ? '—' : distance.toFixed(1)} / {model.routeLengthM.toFixed(1)} m</span>
        <label className="field"><span>{t('Corner name')}</span>
          <input type="text" maxLength={16} placeholder={suggested} value={name} onChange={e => setName(e.target.value)} />
        </label>
        <div className="sector-marker-coordinates">
          {(['Entry (m)', 'Exit (m)'] as const).map((label, index) => {
            const update = index ? setExit : setEntry
            return <div className="field" key={label}>
              <label>{t(label)}<input type="number" step="any" min={0} value={index ? exit : entry} onChange={e => update(e.target.value)} /></label>
              <button className="property-panel__add" disabled={distance === null}
                onClick={() => distance !== null && update(String(Math.min(model.routeLengthM, +distance.toFixed(2))))}>
                {t(index ? 'Set exit here' : 'Set entry here')}
              </button>
            </div>
          })}
        </div>
        <label className="corner-wrap"><input type="checkbox" checked={wrap} onChange={e => setWrap(e.target.checked)} />{t('Crosses the finish line')}</label>
        <div className="property-panel__add-row">
          <button className="property-panel__add" onClick={save}>{t(editing < 0 ? 'Add corner' : 'Update corner')}</button>
          <button className="property-panel__delete" onClick={reset}>{t('Cancel')}</button>
        </div>
        {error && <span role="alert" className="sector-timing-error">{t(error)}</span>}
        <span className="field__hint">{t('Enable corner labels in GPS Track style for preview and export.')}</span>
      </>}
    </details>
  </>
}
