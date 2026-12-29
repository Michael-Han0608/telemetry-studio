import { useState } from 'react'
import { dateOf, type BestEdit, type BestRecord } from '@shared/project/bestHistory'
import { meanLap, sessionId, sessionList, type SessionOrder } from '@shared/project/sessions'
import { formatBroadcastTime as time, formatBroadcastDelta as delta } from '@shared/telemetry/broadcastSectors'
import { t } from '../i18n'
import { directionLabel } from './TrackProfile'
import { KartEditor, kartLabel } from './KartModel'
import { SessionNote, type OpenNote } from './SessionNote'

function when(record: BestRecord) {
  if (record.drivingDate) return record.drivingDate + ' · ' + t('Manual date')
  return record.cameraUtc ? dateOf(record) + ' ' + record.cameraUtc.slice(11, 19) + ' UTC' : t('Date unknown')
}

function Result({ record, base, models, edit, openNote }: {
  record: BestRecord; base?: BestRecord; models: string[]; edit: (change: BestEdit) => void; openNote: OpenNote
}) {
  const [date, setDate] = useState(record.drivingDate ?? '')
  const { lap, laps } = record
  const average = meanLap(record)
  return <details className="pb-result">
    <summary>
      <strong>{time(lap.timeMs)}</strong> · {t('Lap')} {lap.lapNumber}
      {base && <b className={base.source === record.source ? 'is-base' : ''}>{base.source === record.source
        ? t('Baseline') : delta(lap.timeMs - base.lap.timeMs) + ' s'}</b>}
      <span>{when(record)} · {kartLabel(record.kartModel)}
        {(record.note || record.noteCandidates) && ' · ' + t('Session note')}</span>
      <span>{record.projectName} · {sessionId(record).slice(0, 8)}</span>
    </summary>
    <div>
      <SessionNote record={record} open={openNote} />
      {laps && average !== null ? <>
        <span>{t('Eligible laps')} <b>{laps.length}</b> · {t('Average lap')} <b>{time(average)}</b></span>
        <table>
          <thead><tr><th>{t('Lap')}</th><th>{t('Start time')}</th><th>{t('Lap time')}</th></tr></thead>
          <tbody>{laps.map(l => <tr key={l.lapNumber} className={l.lapNumber === lap.lapNumber ? 'is-best' : ''}>
            <th scope="row">#{l.lapNumber}</th><td>{time(l.startMs)}</td><td>{time(l.timeMs)}</td>
          </tr>)}</tbody>
        </table>
      </> : <span>{t('Only the best lap was stored. Save the source project again to include eligible laps.')}</span>}
      <strong>{t('Best lap details')}</strong>
      <span>{record.videos.join(' · ')}</span>
      <span>{record.gps}{record.log && ' · ' + record.log} · {time(lap.startMs)} – {time(lap.startMs + lap.timeMs)}</span>
      {record.profile && <span>{record.profile.venue} · {record.profile.layout} · {directionLabel(record.direction ?? 'unknown')}</span>}
      <span>{record.trackName} · {record.lengthM.toFixed(1)} m · {t('Heading')} {record.headingDeg.toFixed(1)}°</span>
      <span>{t('Radius')} {record.radiusM} m · {record.interpolate ? t('Interpolated crossing') : t('GPS sample')}</span>
      {lap.sectorsMs.map((ms, i) => <span key={i}>S{i + 1} · {time(ms)}
        {i < 2 && ' · ' + lap.gatesM[i].toFixed(1) + ' m · ' + (lap.manual[i] ? t('Manual position') : t('Auto'))}</span>)}
      <span>{t('Start / finish corrections')} · {lap.correctionsMs.map(ms => delta(ms)).join(' / ')} s</span>
      <span>{t('Ignored crossings')} {lap.ignored} · {t('Excluded laps')} {lap.excluded}</span>
      {record.cameraUtc && <span>{t('Camera date hint (UTC)')} · {record.cameraUtc.slice(0, 19).replace('T', ' ')}</span>}
      <KartEditor key={record.kartModel ?? ''} record={record} models={models} edit={edit} />
      <label className="field"><span>{t('Driving date (manual)')}</span>
        <input type="date" value={date} onChange={e => setDate(e.target.value)} />
      </label>
      <div className="property-panel__add-row">
        <button className="property-panel__add" disabled={date === (record.drivingDate ?? '')}
          onClick={() => edit({ action: 'date', date: date || null })}>{t('Save date')}</button>
        <button className="property-panel__delete" onClick={() => {
          if (window.confirm(t('Delete this result, its date, model and notes from this device?'))) edit({ action: 'delete' })
        }}>{t('Delete result')}</button>
      </div>
    </div>
  </details>
}

type Edit = (record: BestRecord, change: BestEdit) => void

function SessionGroup({ records, layout, models, edit, openNote }: {
  records: BestRecord[]; layout: string; models: string[]; edit: Edit; openNote: OpenNote
}) {
  const [chosen, setChosen] = useState('')
  const kartModel = !chosen ? undefined : chosen === 'unknown' ? null : chosen.slice(6)
  const [day, setDay] = useState('')
  const [query, setQuery] = useState('')
  const [order, setOrder] = useState<SessionOrder>('newest')
  const [baseline, setBaseline] = useState('')
  const { rows, days, total, selected, base } = sessionList(records, { layout, kartModel, day, query, order, baseline })
  const counts = new Map<string, number>()
  for (const r of records) if (r.layout === layout) {
    const name = r.kartModel ?? ''
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  if (!counts.size) return <span className="field__hint">{t('No saved sessions for these timing conditions.')}</span>
  // Leave an explicit selection visible even if editing the last row empties it.
  const options = [...new Set([...counts.keys(), kartModel ?? ''])].filter(Boolean).sort()
  return <>
    <label className="field"><span>{t('Filter by kart model')}</span>
      <select className="session-kart" value={chosen} onChange={e => { setChosen(e.target.value); setBaseline('') }}>
        <option value="">{t('All models')} · {total}</option>
        <option value="unknown">{t('Unknown')} · {counts.get('') ?? 0}</option>
        {options.map(m => <option value={'model:' + m} key={m}>{m} · {counts.get(m) ?? 0}</option>)}
      </select>
    </label>
    <label className="field"><span>{t('Driving date')}</span>
      <select className="session-day" value={day} onChange={e => { setDay(e.target.value); setBaseline('') }}>
        <option value="">{t('All dates')}</option>
        {day && !days.includes(day) && <option value={day}>{day === 'unknown' ? t('Date unknown') : day} · 0</option>}
        {days.map(d => <option key={d} value={d}>{d === 'unknown' ? t('Date unknown') : d}</option>)}
      </select>
    </label>
    <label className="field"><span>{t('Project, video, session ID or note')}</span>
      <input type="search" className="session-search" value={query} onChange={e => { setQuery(e.target.value); setBaseline('') }} />
    </label>
    <label className="field"><span>{t('Sort sessions')}</span>
      <select className="session-order" value={order} onChange={e => setOrder(e.target.value as SessionOrder)}>
        <option value="newest">{t('Newest first')}</option>
        <option value="oldest">{t('Oldest first')}</option>
        <option value="fastest">{t('Fastest lap first')}</option>
      </select>
    </label>
    {base && <label className="field"><span>{t('Compare best laps to')}</span>
      <select className="session-baseline" value={selected ? sessionId(selected) : ''}
        title={selected && selected.projectName + ' · ' + when(selected)} onChange={e => setBaseline(e.target.value)}>
        <option value="">{t('Fastest in this list')}</option>
        {rows.map(r => <option key={r.source} value={sessionId(r)} title={r.projectName + ' · ' + when(r)}>
          {sessionId(r).slice(0, 8)} · {time(r.lap.timeMs)} · {dateOf(r) ?? t('Date unknown')}
        </option>)}
      </select>
    </label>}
    <div className="session-count" role="status">
      <b>{t('Sessions')} {rows.length} / {total}</b>
      {(chosen || day || query) && <button className="property-panel__add" onClick={() => {
        setChosen(''); setDay(''); setQuery(''); setBaseline('')
      }}>{t('Clear filters')}</button>}
    </div>
    {!rows.length ? <span className="field__hint">{t('No matching sessions.')}</span> : <>
      <span className="field__hint">{t('Negative means faster than the baseline. Browsing leaves PBs and reference laps unchanged.')}</span>
      {rows.map(r => <Result key={r.source + ':' + r.drivingDate} record={r} base={base} models={models} openNote={openNote} edit={change => edit(r, change)} />)}
    </>}
  </>
}

export function SessionHistory({ records, held, layout, name, models, edit, openNote }: {
  records: BestRecord[]; held: BestRecord[]; layout: string | null; name?: string; models: string[]; edit: Edit; openNote: OpenNote
}) {
  const [browse, setBrowse] = useState('')
  const layouts = new Map(records.map(r => [r.layout, r]))
  const selected = layouts.has(browse) ? browse : layout ?? records[0]?.layout
  const group = selected && layouts.get(selected)
  return <details className="track-library session-history">
    <summary>{t('Session history')} · {records.length}
      {held.length > 0 && <span className="sector-timing-error"> · {t('Check recordings')} {held.length}</span>}
    </summary>
    {!records.length ? <span className="field__hint">{t('Save a project with eligible laps on a verified track to record a session.')}</span> : <>
      <label className="field"><span>{t('Saved results by layout')}</span>
        <select className="session-layout" value={selected} onChange={e => setBrowse(e.target.value)}>
          {layout && !layouts.has(layout) && <option value={layout}>{name} · 0</option>}
          {Array.from(layouts, ([id, r]) => <option key={id} value={id}>{r.trackName} · {r.headingDeg.toFixed(0)}° · {id.slice(0, 8)}</option>)}
        </select>
      </label>
      {group && <span className="field__hint">{group.profile && group.profile.venue + ' · ' + group.profile.layout + ' · '}
        {directionLabel(group.direction ?? 'unknown')} · {t('Heading')} {group.headingDeg.toFixed(1)}° · {t('Radius')} {group.radiusM} m · {group.interpolate ? t('Interpolated crossing') : t('GPS sample')}</span>}
      {selected && <SessionGroup key={selected} layout={selected} records={records} edit={edit} models={models} openNote={openNote} />}
    </>}
    {held.length > 0 && <div className="session-held">
      <span className="sector-timing-error">{t('Overlapping recordings are excluded from comparisons, PBs and references. Check the projects and dates, then save the complete recording or delete duplicates.')}</span>
      {held.map(r => <Result key={r.source + ':' + r.drivingDate} record={r} models={models} openNote={openNote} edit={change => edit(r, change)} />)}
    </div>}
  </details>
}
