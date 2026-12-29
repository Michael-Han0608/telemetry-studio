import { Activity, memo, useEffect, useMemo, useState } from 'react'
import { byTime, dateOf, earlierBest, kartModels, previousSession, type BestEdit, type BestHistory, type BestRecord } from '@shared/project/bestHistory'
import type { Track } from '@shared/project/tracks'
import { formatBroadcastTime as time, formatBroadcastDelta as delta } from '@shared/telemetry/broadcastSectors'
import { sameBestLine, sessionPerformance, type TheoreticalLap } from '@shared/telemetry/personalBest'
import type { TrackTimingModel } from '@shared/telemetry/trackTiming'
import { ALL_LAPS_EXCLUDED, allUsableLapsExcluded } from '../store/trackLibrary'
import { useProjectStore } from '../store/projectStore'
import { t, useLanguage } from '../i18n'
import { SessionHistory } from './SessionHistory'
import { SessionNote, SessionNoteDialog } from './SessionNote'
import { KartEditor } from './KartModel'
import { ReferenceSelector } from './ReferenceSelector'

function TheoreticalResult({ result, best, name, issue }: {
  result?: TheoreticalLap | null; best: BestRecord['lap'] | null; name?: string; issue: string
}) {
  const seconds = (ms: number) => (Math.round(ms) / 1000).toFixed(3)
  return <details className="track-library theoretical-lap">
    <summary>{t('Session theoretical best')} {result && <strong>{time(result.timeMs)}</strong>}</summary>
    {!result || !best ? <span className="field__hint" role="status">{t(issue)}</span> : <>
      <span className="field__hint">{name} · {t('Eligible laps')} {result.lapCount}</span>
      <div className="theoretical-lap__comparison">
        <span>{t('Fastest actual lap')} #{best.lapNumber}</span>
        <b>{time(best.timeMs)}</b>
        <span>{t('Potential gain')}</span><strong>{seconds(result.gainMs)} s</strong>
      </div>
      <table>
        <thead><tr><th>{t('Split')}</th><th>{t('Best time')}</th><th>{t('Lap')}</th><th>{t('Gain (s)')}</th></tr></thead>
        <tbody>{result.sectors.map((sector, i) => <tr key={i}>
          <th scope="row">S{i + 1}</th><td>{time(sector.timeMs)}</td><td>#{sector.lapNumber}</td>
          <td>{seconds(sector.gainMs)}</td>
        </tr>)}</tbody>
      </table>
      <span className="field__hint">{t('Sum of the best splits from this session. Only actual laps count for PBs and references.')}</span>
    </>}
  </details>
}

type Props = {
  model: TrackTimingModel | null; match?: Track; raw: string | null | undefined; checking: boolean
  retryLibrary: () => void
}

export const PersonalBests = memo(function PersonalBests({ model, match, raw, checking, retryLibrary }: Props) {
  useLanguage()
  const imported = useProjectStore(s => s.imported)
  const startFinish = useProjectStore(s => s.startFinish)
  const startFinishRadiusM = useProjectStore(s => s.startFinishRadiusM)
  const crossingAdjustmentsMs = useProjectStore(s => s.crossingAdjustmentsMs)
  const ignoredCrossings = useProjectStore(s => s.ignoredCrossings)
  const excludedLaps = useProjectStore(s => s.excludedLaps)
  const sectorTiming = useProjectStore(s => s.sectorTiming)
  const [revision, setRevision] = useState(0)
  const [editFailed, setEditFailed] = useState(false)
  const [editor, setEditor] = useState<{ record: BestRecord; history: BestHistory } | null>(null)
  const edit = (record: BestRecord, change: BestEdit) => {
    if (!liveHistory) return false
    const ok = window.api.editBest(record, change)
    setEditFailed(!ok && change.action !== 'note')
    setRevision(r => r + 1)
    return ok
  }
  useEffect(() => {
    const refresh = () => setRevision(r => r + 1)
    const unsubscribe = window.api.onBestsChanged(refresh)
    window.addEventListener('focus', refresh)
    refresh()
    return () => { unsubscribe(); window.removeEventListener('focus', refresh) }
  }, [])
  const clips = imported?.clips
  const liveHistory = useMemo(() => clips && raw !== undefined ? window.api.readBests(clips, raw, match?.name) : null,
    [clips, raw, match, revision])
  const performance = useMemo(() => {
    if (!match || !model || !imported || imported.telemetry.gpsStream === 'none') return null
    const { samples, videoDurationMs } = imported.telemetry
    return sessionPerformance({ samples, durationMs: videoDurationMs, startFinish, startFinishRadiusM,
      crossingAdjustmentsMs, ignoredCrossings, excludedLaps, sectorTiming }, match, model)
  }, [imported, model, match, startFinish, startFinishRadiusM, crossingAdjustmentsMs, ignoredCrossings, excludedLaps, sectorTiming])
  if (!imported) return null
  const candidate = performance?.best ?? null
  const wrongLine = match && !sameBestLine({ startFinish, startFinishRadiusM }, match)
  const theory = <TheoreticalResult result={performance?.theoretical} best={candidate} name={match?.name}
    issue={checking ? 'Checking saved tracks…'
      : !startFinish ? 'Set the start/finish line above first.'
      : !match ? 'A unique GPS match to a saved layout and direction is required.'
      : wrongLine ? 'Apply the same timing line and radius before comparing.'
      : candidate ? 'GPS does not verify this layout and direction.'
      : model && allUsableLapsExcluded(model) ? ALL_LAPS_EXCLUDED
      : model?.error ?? 'No eligible complete lap. Check GPS, sectors, exclusions and crossing edits.'} />
  // During an outage keep the filtered list mounted but hidden behind the editor.
  // Only a fresh read can enable writes. The edit still compares the original row.
  const history = liveHistory ?? editor?.history
  if (!history) return <>
    <span className="sector-timing-error" role="alert">{t('Personal bests unavailable. Check the track library and storage.')}</span>
    {theory}
  </>
  const openNote = (record: BestRecord) => setEditor({ record, history })
  const { source, layout, aliases, conflict, coverage } = history
  const models = kartModels(history.records)
  const held = new Set(history.held)
  const records = history.records.filter(r => !held.has(r.source))
  const same = records.filter(r => r.layout === layout).sort(byTime)
  const saved = conflict ? undefined : records.find(r => r.source === source)
  const sources = same.filter(r => !history.overlapping.includes(r.source))
  const previous = saved?.layout === layout ? earlierBest(sources, saved) : undefined
  const best = same[0], other = same.find(r => !aliases.includes(r.source))
  const predicted = Math.min(candidate?.timeMs ?? Infinity, other?.lap.timeMs ?? Infinity)
  const removal = !checking && !candidate ? history.removal : null
  const replacing = !checking && candidate && saved && saved.layout !== layout ? saved : null
  const removalWarning = removal
    ? t('Saving without an eligible lap may remove {results} local result(s).').replace('{results}', String(removal.results)) +
      (removal.notes ? ' ' + t('You will be asked before deleting {notes} note(s). Deleted notes cannot be restored automatically.')
        .replace('{notes}', String(removal.notes)) : '')
    : replacing ? t('Saving will remove the previous result for these videos.') : ''
  const cameraMs = clips?.[0]?.video.recordedUtcMs
  const current = saved?.layout === layout ? saved : source && layout ? {
    source, layout, drivingDate: null,
    cameraUtc: cameraMs && Number.isFinite(new Date(cameraMs).getTime()) ? new Date(cameraMs).toISOString() : null
  } : null
  return <>
  {editor && <SessionNoteDialog record={editor.record} close={() => setEditor(null)}
    available={!!liveHistory} retry={() => { retryLibrary(); setRevision(r => r + 1) }}
    save={note => edit(editor.record, { action: 'note', note })} />}
  <Activity mode={liveHistory ? 'visible' : 'hidden'}>
  {editFailed && <span role="alert" className="sector-timing-error">{t('Result changed or storage unavailable. Check the list and retry.')}</span>}
  <ReferenceSelector model={model} candidate={candidate} records={sources}
    previous={current ? previousSession(sources, current) : undefined}
    issue={checking ? 'Checking saved tracks…' : conflict ? 'Check the camera times and driving dates.'
      : !match ? 'Personal bests require a unique GPS match to a saved track.'
      : wrongLine ? 'Apply the same timing line and radius before comparing.'
      : !candidate ? 'No eligible complete lap. Check GPS, sectors, exclusions and crossing edits.' : null} />
  <details className="track-library personal-bests">
    <summary>{t('Personal bests')} {best && <strong>{time(best.lap.timeMs)}</strong>}
      {removalWarning && <span className="sector-timing-error"> · {removalWarning}</span>}
    </summary>
    <div className="pb-current">
      {conflict ? <small role="alert" className="sector-timing-error">
        {t('Conflicting camera times or driving dates. Check the videos and saved dates. Saving will leave these results unchanged.')}
      </small> : match ? <>
        <strong>{match.name} · {layout?.slice(0, 8)}</strong>
        <span>{t('Saved PB')} <b>{best ? time(best.lap.timeMs) : '—'}</b></span>
        <span>{t('This session')} <b>{candidate ? time(candidate.timeMs) + ' · ' + t('Lap') + ' ' + candidate.lapNumber : '—'}</b></span>
        {candidate && best && <span>{t('Gap to saved PB')} <b>{delta(candidate.timeMs - best.lap.timeMs)} s</b></span>}
        {previous && saved && candidate && <span>
          {dateOf(previous) === dateOf(saved) ? t('Earlier session (UTC)') + ' · ' + previous.cameraUtc?.slice(11, 19)
            : t('Previous day on track') + ' · ' + dateOf(previous)}
          <b>{time(previous.lap.timeMs)} · {delta(candidate.timeMs - previous.lap.timeMs)} s</b>
        </span>}
        {!coverage && predicted !== (best?.lap.timeMs ?? Infinity) && <span>{t('PB after saving')} <b>{Number.isFinite(predicted) ? time(predicted) : '—'}</b></span>}
        {!candidate && <small>{wrongLine ? t('Apply the same timing line and radius before comparing.') : t('No eligible complete lap. Check GPS, sectors, exclusions and crossing edits.')}</small>}
      </> : <small>{checking ? t('Checking saved tracks…') : t('Personal bests require a unique GPS match to a saved track.')}</small>}
      {removalWarning && <small className="sector-timing-error">
        {removalWarning} {replacing && <>{replacing.trackName} · {time(replacing.lap.timeMs)}</>}
        {!!removal?.chapterNotes && t('This includes {count} note(s) from separately saved chapters.')
          .replace('{count}', String(removal.chapterNotes))}
      </small>}
      {saved ? <>
        <small>{saved.projectName} · {(saved.sessionId ?? saved.source).slice(0, 8)}</small>
        <SessionNote record={saved} open={openNote} />
        <KartEditor key={saved.source + ':' + (saved.kartModel ?? '')} record={saved} models={models} current edit={change => edit(saved, change)} />
      </> : !conflict && <small>{t('Save an eligible session first to add a note or set its kart model.')}</small>}
      <small>{t('Optional, stored on this device. Models only filter Session history when you choose.')}</small>
      {!checking && (coverage === 'overlap' || (coverage === 'extends' && candidate)) && <small className="sector-timing-error" role="status">{t(coverage === 'extends'
        ? 'A verified full session with eligible laps replaces chapter results and keeps their notes. Check any manual driving date first.'
        : 'These chapters overlap a saved recording. Use the complete recording and check the layout and dates in Session history.')}</small>}
      <small>{t('Manual project saves update one result per video sequence on this device. Autosaves do not count.')}</small>
    </div>
  </details>
  <SessionHistory records={records} held={history.records.filter(r => held.has(r.source))} layout={layout}
    name={match?.name} models={models} edit={edit} openNote={openNote} />
  {theory}
  </Activity>
  </>
})
