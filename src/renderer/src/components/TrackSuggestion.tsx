import { useEffect, useMemo, useState } from 'react'
import type { TelemetrySample } from '@shared/types'
import { ALL_LAPS_EXCLUDED, suggestionError, type Track } from '../store/trackLibrary'
import type { Recognition } from '@shared/telemetry/trackRecognition'
import { routeLabel } from './TrackProfile'
import { useProjectStore } from '../store/projectStore'
import { t, useLanguage } from '../i18n'

const labels = {
  legacy: 'Save a track again to enable GPS recognition.',
  insufficient: 'Not enough continuous GPS laps to suggest a track.',
  ambiguous: 'Uncertain match or similar layouts. Choose a track manually.',
  reverse: 'Opposite direction detected. Check the layout manually.',
  unknown: 'No matching track found.',
  unavailable: 'Track recognition unavailable. Choose a track manually.'
}

export function useTrackRecognition(tracks?: Track[]) {
  const samples = useProjectStore(s => s.imported?.telemetry.samples)
  const [completed, setCompleted] = useState<{ samples: TelemetrySample[]; tracks: Track[]; result: Recognition }>()
  useEffect(() => {
    if (!samples || !tracks?.length) return
    let worker: Worker | undefined
    let active = true
    const finish = (result: Recognition) => {
      if (active) setCompleted({ samples, tracks, result })
      worker?.terminate()
    }
    try {
      worker = new Worker(new URL('../store/trackRecognition.worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = event => finish(event.data)
      worker.onerror = () => finish({ kind: 'unavailable' })
      worker.postMessage({ samples, tracks })
    } catch { finish({ kind: 'unavailable' }) }
    return () => { active = false; worker?.terminate() }
  }, [samples, tracks])

  const result = completed && completed.samples === samples && completed.tracks === tracks ? completed.result : null
  const match = result?.kind === 'match' ? tracks?.find(track => track.name === result.name) : undefined
  return { result, match }
}

export function TrackSuggestion({ result, match, select }: ReturnType<typeof useTrackRecognition> & { select: (name: string) => void }) {
  useLanguage()
  const imported = useProjectStore(s => s.imported)
  const startFinish = useProjectStore(s => s.startFinish)
  const startFinishRadiusM = useProjectStore(s => s.startFinishRadiusM)
  const crossingAdjustmentsMs = useProjectStore(s => s.crossingAdjustmentsMs)
  const corners = useProjectStore(s => s.corners)
  const ignoredCrossings = useProjectStore(s => s.ignoredCrossings)
  const excludedLaps = useProjectStore(s => s.excludedLaps)
  const error = useMemo(() => imported && match ? suggestionError({
    imported, startFinish, startFinishRadiusM, crossingAdjustmentsMs, ignoredCrossings, excludedLaps, corners
  }, match) : null, [imported, match, startFinish, startFinishRadiusM, crossingAdjustmentsMs, ignoredCrossings, excludedLaps, corners])

  if (!imported) return null
  return <div className="track-suggestion" role="status">
    {!result ? t('Checking saved tracks…') : result.kind === 'match'
      ? <>
          <strong>{error ? t('Identified track') : t('Suggested track')} · {result.name}</strong>
          {match && !match.profile && <small>{routeLabel(match)}</small>}
          {error ? <>
            <span>{result.laps} {t('matching laps in the original GPS data.')}</span>
            <span className="sector-timing-error">{t('Cannot apply to this project.')} {t(error)}</span>
            {error !== ALL_LAPS_EXCLUDED && <span>{t('Check crossing corrections and ignored crossings. Your edits are unchanged.')}</span>}
          </> : <>
            <span>{result.laps} {t('matching laps. Project unchanged.')}</span>
            <button className="property-panel__add" onClick={() => select(result.name)}>{t('Review track')}</button>
          </>}
        </>
      : t(labels[result.kind])}
  </div>
}
