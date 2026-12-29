import { t, useLanguage } from '../i18n'
import { memo, useEffect, useMemo, useState } from 'react'
import type { LatLon } from '@shared/types'
import { detectLapTiming, nearestLatLon } from '@shared/telemetry/laps'
import { computeTrackTiming, DEFAULT_SECTOR_TIMING, markerCoordinate, planSectorEdit, type TrackTimingModel } from '@shared/telemetry/trackTiming'
import CornerEditor from './CornerEditor'
import { verifiedCorners, type CornerRegion } from '@shared/telemetry/corners'
import TrackLibrary from './TrackLibrary'
import { useReference } from '../store/reference'
import { useProjectStore } from '../store/projectStore'

const TimingMap = memo(function TimingMap({ model, regions }: { model: TrackTimingModel; regions: CornerRegion[] | null }): React.JSX.Element | null {
  useLanguage()
  const points = model.route
  if (!points.length) return null
  const cos = Math.cos(points[0].lat * Math.PI / 180)
  const xs = points.map((p) => p.lon * cos), ys = points.map((p) => p.lat)
  const left = Math.min(...xs), top = Math.max(...ys)
  const scale = Math.min(260 / Math.max(1e-9, Math.max(...xs) - left), 140 / Math.max(1e-9, top - Math.min(...ys)))
  const pos = (p: LatLon): [number, number] => [20 + (p.lon * cos - left) * scale, 20 + (top - p.lat) * scale]
  const markers = [{ label: 'S3 / Finish', point: points[0], color: '#ffffff' },
    ...(model.gates ? [{ label: 'S1', point: model.gates.s1, color: '#ffd60a' }, { label: 'S2', point: model.gates.s2, color: '#3ddc71' }] : [])]
  return <svg viewBox="0 0 310 180" className="sector-timing-map" role="img" aria-label={t("Fixed sector locations on the reference circuit")}>
    <polyline points={points.map((p) => pos(p).join(',')).join(' ')} fill="none" stroke="#8d929c" strokeWidth="2" />
    {regions?.map(region => {
      const [x, y] = pos(region.midpoint)
      return <g key={region.name} className="corner-region">
        {region.paths.map((path, i) => <polyline key={i} points={path.map(p => pos(p).join(',')).join(' ')}
          fill="none" stroke="#ffb454" strokeWidth="4" strokeLinecap="round" />)}
        <text x={Math.min(258, Math.max(52, x))} y={y < 22 ? y + 14 : y - 7} textAnchor="middle"
          stroke="#17171b" strokeWidth="3" paintOrder="stroke" fill="#fff2dc" fontSize="11">{region.name}</text>
      </g>
    })}
    {markers.map(({ label, point, color }) => {
      const [x, y] = pos(point)
      return <g key={label}><circle cx={x} cy={y} r="4" fill={color} stroke="#17171b" strokeWidth="2" />
        <text x={x > 230 ? x - 6 : x + 6} y={y < 18 ? y + 15 : y - 6} textAnchor={x > 230 ? 'end' : 'start'} fill={color} fontSize="11">{label}</text></g>
    })}
  </svg>
})

function MarkerEditor({ label, point, manual, currentTime, onChange }: {
  label: string; point: LatLon | null; manual: boolean; currentTime: number | null; onChange: (p: LatLon | number | null) => string | null
}): React.JSX.Element {
  const [lat, setLat] = useState(''), [lon, setLon] = useState('')
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    setLat(point ? markerCoordinate(point.lat) : '')
    setLon(point ? markerCoordinate(point.lon) : '')
    setError(null)
  }, [point?.lat, point?.lon, manual])
  const apply = (input: LatLon | number | null) => setError(onChange(input))
  const valid = lat.trim() !== '' && lon.trim() !== '' && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon)) &&
    Math.abs(Number(lat)) <= 90 && Math.abs(Number(lon)) <= 180
  return <div className="sector-marker-editor">
    <span className="field__hint">{label} · {manual ? t("Manual position") : t("Fixed automatic position")}</span>
    <div className="property-panel__add-row">
      <button className="property-panel__add" disabled={currentTime === null} onClick={() => currentTime !== null && apply(currentTime)}>{t("Set")} {label} {t("here")}</button>
      {manual && <button className="property-panel__delete" onClick={() => apply(null)}>{t("Auto")}</button>}
    </div>
    <form onSubmit={(event) => { event.preventDefault(); if (valid) apply({ lat: Number(lat), lon: Number(lon) }) }}>
      <div className="sector-marker-coordinates">
        <label className="field"><span>{t("Latitude")}</span><input type="number" step="any" min={-90} max={90} aria-label={`${label} ${t("Latitude")}`} value={lat} onChange={(e) => setLat(e.target.value)} inputMode="decimal" /></label>
        <label className="field"><span>{t("Longitude")}</span><input type="number" step="any" min={-180} max={180} aria-label={`${label} ${t("Longitude")}`} value={lon} onChange={(e) => setLon(e.target.value)} inputMode="decimal" /></label>
      </div>
      <button className="property-panel__add" type="submit" disabled={!valid}>{t("Apply")} {label} {t("coordinates")}</button>
    </form>
    {error && <p className="sector-timing-error" role="alert">{t(error)}</p>}
  </div>
}

export default function SectorTimingSettings({ setFinishHere }: { setFinishHere: () => void }): React.JSX.Element {
  const { active } = useReference()
  const generation = useProjectStore(s => s.projectGeneration)
  const imported = useProjectStore((s) => s.imported)
  const startFinish = useProjectStore((s) => s.startFinish)
  const radius = useProjectStore((s) => s.startFinishRadiusM)
  const adjustments = useProjectStore((s) => s.crossingAdjustmentsMs)
  const ignored = useProjectStore((s) => s.ignoredCrossings)
  const excludedLaps = useProjectStore((s) => s.excludedLaps)
  const settings = useProjectStore((s) => s.sectorTiming)
  const setSettings = useProjectStore((s) => s.setSectorTiming)
  const cts = useProjectStore((s) => s.currentTimeMs)
  const model = useMemo(() => {
    if (!imported || !startFinish) return null
    const detected = detectLapTiming(imported.telemetry.samples, startFinish, radius, adjustments, ignored, excludedLaps)
    return computeTrackTiming(imported.telemetry.samples, detected.crossings, settings, detected.excludedLapNumbers, active)
  }, [imported, startFinish, radius, adjustments, ignored, settings, excludedLaps, active])
  const corners = useProjectStore(s => s.corners)
  const regions = useMemo(() => verifiedCorners(model, startFinish, corners), [model, startFinish, corners])
  const current = imported ? nearestLatLon(imported.telemetry.samples, cts) : null
  function edit(key: 's1' | 's2', input: LatLon | number | null): string | null {
    if (!model || !imported) return null
    if (input === null) {
      setSettings({ ...settings, [key]: null })
      return null
    }
    const result = planSectorEdit(imported.telemetry.samples, model, settings, key, input)
    if ('error' in result) return result.error
    if (result.settings !== settings) setSettings(result.settings)
    return null
  }
  const lap = model?.laps.find((l) => cts >= l.start && (cts < l.end || (!l.completed && cts === l.end)))
  return <div className="property-panel__section">
    <div className="property-panel__header"><span>{t("Sectors & Delta")}</span></div>
    <span className="field__hint">{t("Delta, prediction and broadcast splits share one reference. Pause at a sector line to set its position.")}</span>
    <TrackLibrary key={'tracks-' + generation} model={model} />
    {model && <TimingMap model={model} regions={regions} />}
    <CornerEditor key={'corners-' + generation} model={model} regions={regions} />
    {!startFinish && (settings.s1 || settings.s2 ? <>
      <span className="field__hint">{t("Manual sector markers are retained. Set the finish line again to restore them, or switch to automatic sectors.")}</span>
      <button className="property-panel__delete" onClick={() => {
        if (window.confirm(t("Remove all manual sector markers and use automatic sectors?"))) setSettings(DEFAULT_SECTOR_TIMING)
      }}>{t("Restore automatic sectors")}</button>
    </> : <span className="field__hint">{t("Set the start/finish line above first.")}</span>)}
    {model && <>

      <span className="field__hint">{model.referenceLapNumber !== null ? `${t("Fixed circuit from lap")} ${model.referenceLapNumber} (${model.routeLengthM.toFixed(0)} m).` : ''}</span>
      {model.error && <p className="sector-timing-error" role="status">{t(model.error)}</p>}
      {lap?.reason && cts > lap.validUntil && <p className="sector-timing-error" role="status">{t("Timing unavailable:")} {t(lap.reason.replaceAll('-', ' '))}{t(". This interval cannot be a reference lap.")}</p>}
      {lap?.excluded && <p className="field__hint" role="status">{t("Lap")} {lap.lapNumber} {t("is manually excluded from results. Restore it in Lap results below the video.")}</p>}
      {lap?.longStopAt != null && cts >= lap.longStopAt && <p className="field__hint" role="status">{t("Slow/stopped for at least 10 s. This is a suggestion only; use Lap results to decide whether this lap counts.")}</p>}
      <MarkerEditor label={t("S1 end")} point={settings.s1 ?? model.gates?.s1 ?? null} manual={!!settings.s1} currentTime={current ? cts : null}
        onChange={(input) => edit('s1', input)} />
      <MarkerEditor label={t("S2 end")} point={settings.s2 ?? model.gates?.s2 ?? null} manual={!!settings.s2} currentTime={current ? cts : null}
        onChange={(input) => edit('s2', input)} />
      <div className="sector-marker-editor">
        <span className="field__hint">{t("S3 end = lap start/finish. Changing this also changes lap detection.")}</span>
        <button className="property-panel__add" disabled={!current} onClick={setFinishHere}>{t("Set S3 / finish here")}</button>
      </div>
      {!current && <span className="field__hint">{t("No reliable GPS at the current frame. Choose a frame with GPS to set a marker.")}</span>}
    </>}
  </div>
}
