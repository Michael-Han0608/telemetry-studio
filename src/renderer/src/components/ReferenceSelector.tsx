import { useEffect, useRef, useState } from 'react'
import { dateOf, timingRecord, type BestLap, type BestRecord } from '@shared/project/bestHistory'
import type { ReferenceIssue, ReferenceLink, ReferenceResult, ReferenceTarget } from '@shared/project/reference'
import { formatBroadcastTime as time, formatBroadcastDelta as delta } from '@shared/telemetry/broadcastSectors'
import { getTrackDeltaStateAt, type TrackTimingModel } from '@shared/telemetry/trackTiming'
import { useProjectStore } from '../store/projectStore'
import { useReference } from '../store/reference'
import { t, useLanguage } from '../i18n'

const issues: Record<ReferenceIssue, string> = {
  layout: 'Both recordings must uniquely match the same saved layout and direction.',
  line: 'Apply the same timing line and radius before comparing.',
  current: 'No eligible complete lap. Check GPS, sectors, exclusions and crossing edits.',
  ineligible: 'This lap is excluded, invalid or cannot be aligned. Choose another valid lap.',
  same: 'Choose a different recording with no shared video chapters.',
  deleted: 'The source result no longer exists. Save a valid source project and select a lap again.',
  changed: 'The source has changed. Check the saved result and load the laps again.',
  gps: 'GPS data or synchronization changed. Verify the source and select a lap again.',
  missing: 'Locate the original saved project. If it moved, open and save it again first.',
  cache: 'The source project or its telemetry cache is missing or damaged.',
  media: 'Source video missing, changed or unverifiable. Restore the original and recheck.',
  wrongFile: 'That file is not the saved source project.',
  cancelled: 'File selection cancelled.',
  unavailable: 'Cannot verify the reference. Check the files and local track library.'
}
const reset = () => useProjectStore.setState({ reference: undefined })
const label = (link: ReferenceLink) => t('Lap') + ' ' + link.lapNumber + ' · ' + time(link.timeMs)

export function ReferenceStatus() {
  useLanguage()
  const { result } = useReference()
  const link = useProjectStore(s => s.reference)
  if (!link) return null
  if (result && result.kind !== 'ok') return <button className="import-button import-button--ghost sector-timing-error"
    title={t(issues[result.kind])} onClick={reset}>{t('Reference paused · Use session best')}</button>
  return <span className="toolbar__saved-hint" title={result?.name}>{result
    ? t('Reference lap') + ' · ' + label(link) : t('Checking reference…')}</span>
}

function Readout({ model }: { model: TrackTimingModel }) {
  const cts = useProjectStore(s => s.currentTimeMs)
  const { deltaMs, predictedLapMs } = getTrackDeltaStateAt(model, cts)
  return <span className="reference-readout">Δ <b>{deltaMs === null ? '—' : delta(deltaMs) + ' s'}</b>
    {t('Predicted Lap')} <b>{predictedLapMs === null ? '—' : time(predictedLapMs)}</b></span>
}

type Props = { model: TrackTimingModel | null; candidate: BestLap | null; records: BestRecord[]; previous?: BestRecord; issue: string | null }

export function ReferenceSelector({ model, candidate, records, previous, issue }: Props) {
  useLanguage()
  const link = useProjectStore(s => s.reference)
  const { target, result, refresh } = useReference()
  const [source, setSource] = useState('')
  const record = records.find(r => r.source === source) ?? records[0]
  const [lap, setLap] = useState(0)
  const [pending, setPending] = useState(false)
  const [preview, setPreview] = useState<{ target: ReferenceTarget; id: string; result: ReferenceResult }>()
  // Do not retain an outstanding file selection when switching projects, GPS or timing edits.
  const id = JSON.stringify(record && timingRecord(record))
  const job = useRef(0)
  useEffect(() => {
    setPending(false)
    setPreview(undefined)
    return () => { job.current++ }
  }, [target, id])
  const loaded = preview?.target === target && preview?.id === id ? preview.result : undefined
  const choice = loaded?.kind === 'ok' && loaded.choices.find(c => c.link.lapNumber === lap)
  async function load(locate = false, selected?: ReferenceLink) {
    if (!record || !target) return
    const token = ++job.current
    setPending(true)
    const value = await window.api.loadReference(target, { source: record.source, layout: record.layout,
      project: record.project, locate, link: selected }).catch(() => ({ kind: 'unavailable' } as const))
    if (job.current !== token) return
    setPending(false)
    if (value.kind === 'cancelled' || link !== useProjectStore.getState().reference) return
    setPreview({ target, id, result: value })
    if (value.kind !== 'ok') return
    setLap(selected?.lapNumber ?? value.choices[0].link.lapNumber)
    if (selected && value.active) {
      if (link && Object.entries(selected).every(([k, v]) => link[k as keyof ReferenceLink] === v)) refresh()
      else useProjectStore.setState({ reference: selected })
    } else if (link?.source === record.source && locate) refresh()
  }
  const aligned = result?.kind === 'ok' && result.choices.find(c => c.link.lapNumber === link?.lapNumber)
  return <details className="track-library reference-selector">
    <summary>{t('Reference lap')} · {link ? label(link) : t('Session best (automatic)')}</summary>
    {link && <div className="pb-current reference-active">
      {!result ? <small>{t('Checking reference…')}</small> : result.kind !== 'ok'
        ? <span className="sector-timing-error" role="alert">{t(issues[result.kind])}</span>
        : <strong>{result.name} · {label(link)}</strong>}
      {aligned && <>
        <small>{t('Current gates · gap from this session’s best lap')}</small>
        {aligned.sectors.map((ms, i) => <span key={i}>S{i + 1} · {time(ms)}
          {candidate && <b>{delta(candidate.sectorsMs[i] - ms)} s</b>}</span>)}
        {model && <Readout model={model} />}
      </>}
      <div className="property-panel__add-row">
        {result && result.kind !== 'ok' && <button className="property-panel__add" onClick={refresh}>{t('Recheck')}</button>}
        <button className="property-panel__delete" onClick={reset}>{t('Use session best')}</button>
      </div>
    </div>}
    {issue ? <span>{t(issue)}</span> : !record ? <span>{t('Save another session on this layout to compare laps.')}</span> : <>
      <label className="field"><span>{t('Source project')}</span>
        <select value={record.source} disabled={pending} onChange={e => setSource(e.target.value)}>
          {records.map((r, i) => <option key={r.source} value={r.source}>
            {time(r.lap.timeMs)} · {r.projectName} · {dateOf(r) ?? t('Date unknown')} · {r.source.slice(0, 8)}
            {r.kartModel && ' · ' + r.kartModel}
            {i === 0 && ' · ' + t('Other sessions’ PB')}{previous === r && ' · ' + t('Previous session')}
          </option>)}
        </select>
      </label>
      <div className="pb-current">
        <small>{record.projectName} · {dateOf(record) ?? t('Date unknown')}
          {!record.drivingDate && record.cameraUtc && ' ' + record.cameraUtc.slice(11, 19) + ' UTC'}</small>
        {record.kartModel && <small>{t('Kart model')} · {record.kartModel}</small>}
        {(previous === record || record === records[0]) && <strong>
          {[record === records[0] && t('Other sessions’ PB'), previous === record && t('Previous session')].filter(Boolean).join(' · ')}
        </strong>}
      </div>
      <div className="property-panel__add-row">
        <button className="property-panel__add" disabled={pending} onClick={() => load()}>{t('Load valid laps')}</button>
        <button className="property-panel__add" disabled={pending} onClick={() => load(true)}>{t('Locate project…')}</button>
      </div>
      {pending && <span role="status">{t('Checking reference…')}</span>}
      {loaded && loaded.kind !== 'ok' && <span className="sector-timing-error" role="alert">{t(issues[loaded.kind])}</span>}
      {loaded?.kind === 'ok' && choice && <div className="pb-current">
        {loaded.choices[0].link.lapNumber !== record.lap.lapNumber && <small>{t('The fastest lap cannot be aligned. Only compatible laps are shown.')}</small>}
        <label className="field"><span>{t('Valid laps at current gates')}</span>
          <select disabled={pending} value={lap} onChange={e => setLap(Number(e.target.value))}>
            {loaded.choices.map(c => <option key={c.link.lapNumber} value={c.link.lapNumber}>
              {label(c.link)} · {time(c.link.startMs)} – {time(c.link.startMs + c.link.timeMs)}
            </option>)}
          </select>
        </label>
        <small>{choice.sectors.map((ms, i) => 'S' + (i + 1) + ' ' + time(ms)).join(' · ')}</small>
        <button disabled={pending} className="property-panel__add" onClick={() => load(false, choice.link)}>{t('Use this reference lap')}</button>
      </div>}
    </>}
  </details>
}
