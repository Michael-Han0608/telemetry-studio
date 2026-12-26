import { useEffect, useMemo, useRef, useState } from 'react'
import { MOTION_MODES, type ExternalSources, type GSource, type ImportResult, type MotionMode, type MotionSolution, type TelemetryData, type TelemetrySample } from '@shared/types'
import { attachLog, cameraTrack, clockOffset, matchSpeeds, quality, scaleFor, selectSource, speedAt } from '@shared/telemetry/external'
import { t, translatedError } from '../i18n'
import { detectLapTiming, lapTimesFromCrossings } from '@shared/telemetry/laps'
import { calibratedCoverage } from '@shared/telemetry/motionQuality'
import { createTelemetrySampler, type GForceSource } from '@shared/telemetry/sampleAt'
import { useWidgetStore } from '../store/widgetStore'
import { useProjectStore } from '../store/projectStore'

const MODE_LABEL = {
  legacy: 'Existing source / raw camera IMU', auto: 'Automatic (VQF with GPS fallback)',
  gps: 'GPS estimate', static: 'Static 3D calibration', vqf: 'VQF dynamic compensation',
  cori: 'GoPro CORI (HERO8 experimental)', fused: 'VQF + GPS blend'
} as const

const SOURCE_LABEL: Record<GForceSource, string> = {
  ...MODE_LABEL, camera: 'Camera IMU', recorded: 'VBO G channels', blend: 'IMU / GPS transition', unavailable: 'No G-force reading'
}
const correlation = (value?: number | null) => value == null ? '—' : value.toFixed(2)

function Trace({ points, duration, now, color, peak }: {
  points: TelemetrySample[]; duration: number; now: number; color: string; peak: number
}): React.JSX.Element {
  const path = useMemo(() => {
    let pen = false, d = ''
    for (let i = 0; i <= 640; i++) {
      const speed = speedAt(points, i * duration / 640)
      if (speed === null) { pen = false; continue }
      d += (pen ? 'L' : 'M') + i + ' ' + (96 - speed * 88 / peak).toFixed(2)
      pen = true
    }
    return d
  }, [points, duration, peak])
  return <g>
    <path d={path} fill="none" stroke={color} strokeWidth="1.8" />
    <path d={'M' + (now / duration * 640) + ' 0v100'} stroke="#fff9" />
  </g>
}

export default function Sources({ imported, close, apply }: {
  imported: ImportResult
  close: () => void
  apply: (next: ImportResult, timingChanged: boolean) => void
}): React.JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  const original = imported.telemetry
  const camera = useMemo(() => cameraTrack(original), [original])
  const duration = original.videoDurationMs
  const now = useProjectStore(s => s.currentTimeMs)
  const [draft, setDraft] = useState(original.sources)
  const [archive, setArchive] = useState(original.imuArchive)
  const [mode, setMode] = useState<MotionMode | 'legacy'>(original.motion?.mode ?? 'legacy')
  const [analysis, setAnalysis] = useState<{ telemetry: TelemetryData; solution: MotionSolution }>()
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [cursor, setCursor] = useState(now)
  const first = imported.clips[0].video
  const frame = 1000 / (first.fps || 30)
  useEffect(() => {
    const dlg = ref.current!
    dlg.showModal()
    return () => dlg.close()
  }, [])
  const chosen = useMemo(() => {
    try {
      const withArchive = { ...original, imuArchive: archive }
      if (draft) return selectSource(withArchive, draft)
      const next = { ...withArchive, ...camera, motion: original.sources?.useLog ? undefined : original.motion }
      delete next.sources
      return next
    } catch { return null }
  }, [draft, original, camera, archive])
  const solution = analysis?.telemetry === chosen && analysis.solution.mode === mode ? analysis.solution
    : chosen?.motion?.mode === mode && chosen.imuArchive === original.imuArchive ? chosen.motion : undefined
  const sampler = useMemo(() => {
    if (!chosen || (!solution && mode !== 'legacy' && mode !== 'gps')) return null
    const motion: MotionSolution | undefined = mode === 'gps' ? { mode, segments: [] } : solution
    return createTelemetrySampler({ ...chosen, motion })
  }, [chosen, solution, mode])
  const smoothing = useWidgetStore(s => s.widgets.find(w => w.type === 'gForceDiagram')?.style.smoothingMs)
  const source = sampler?.gForceSourceAt(cursor, smoothing)
  const segments = sampler?.calibratedSegments ?? []
  const coverage = calibratedCoverage(segments, 0, duration)
  const rates = Array.from(new Set(segments.map(s => Math.round(s.hz)))).sort((a,b) => a-b)
  const channels = (key: 'accel' | 'gyro' | 'cori', stride: number) => (archive ?? []).reduce((n, a) => {
    const data = a[key]
    return n + (data.length*3/4-(data.endsWith('==')?2:data.endsWith('=')?1:0))/stride
  },0)
  async function readArchive(): Promise<void> {
    setBusy(true)
    try {
      const next = await window.api.readImu(imported.clips, archive ?? [])
      setArchive(next.length ? next : undefined)
      setNotice(next.length ? t('High-rate IMU loaded.') : t('No high-rate IMU found.'))
    } catch (error) { setNotice(translatedError(error)) }
    finally { setBusy(false) }
  }
  async function analyze(commit: boolean): Promise<void> {
    if (!chosen || busy) return
    if (mode === 'legacy') {
      if (commit) apply({ ...imported, telemetry: { ...chosen, motion: undefined } }, changed)
      return
    }
    setBusy(true)
    setNotice('')
    try {
      // Analyze always reruns the fit, even for a previously saved solution.
      const cached = commit && (solution?.segments.length || analysis?.solution === solution) ? solution : undefined
      const motion = cached ?? await window.api.analyzeMotion({ ...chosen, motion: undefined }, mode)
      if (commit) apply({ ...imported, telemetry: { ...chosen, motion } }, changed)
      else setAnalysis({ telemetry: chosen, solution: motion })
    } catch (error) { setNotice(translatedError(error)) }
    finally { setBusy(false) }
  }
  const points = chosen?.samples ?? []
  const report = useMemo(() => quality(points, duration), [points, duration])
  const stats = useMemo(() => draft ? quality(draft.log.samples, duration) : null, [draft?.log, duration])
  const peak = useMemo(() => [points, camera.samples].reduce((v, list) =>
    list.reduce((max, p) => Math.max(max, p.speed2D), v), 1), [points, camera])
  const readout = (samples: TelemetrySample[]): string => {
    const v = speedAt(samples, cursor)
    return v === null ? '—' : (v * 3.6).toFixed(1) + ' km/h'
  }
  async function pick(): Promise<void> {
    setBusy(true)
    try {
      const log = await window.api.pickVbo()
      if (log) { setDraft(attachLog(original, log)); setNotice('') }
    } catch (error) { setNotice(translatedError(error)) }
    finally { setBusy(false) }
  }
  function change(changes: Partial<ExternalSources>, message = ''): void {
    if (!draft) return
    setDraft({ ...draft, ...changes })
    setNotice(message)
  }
  function sync(): void {
    if (!draft) return
    const best = matchSpeeds(draft)
    if (best) change({ offsetMs: Number(best.offsetMs.toFixed(4)) }, t('Match score') + ' ' + best.score.toFixed(3))
    else setNotice(t('Speed match unavailable or ambiguous. Align manually.'))
  }
  const showVbo = draft?.useLog
  const canReadG = useMemo(() => draft?.log.samples.every(p => p.lateralG !== undefined && p.longitudinalG !== undefined), [draft?.log])
  const changed = original.sources?.useLog || showVbo
    ? !original.sources || !draft || original.sources.useLog !== draft.useLog || draft.log !== original.sources.log ||
      draft.offsetMs !== original.sources.offsetMs || draft.driftMs !== original.sources.driftMs : false
  const line = useProjectStore(s => s.startFinish)
  const radius = useProjectStore(s => s.startFinishRadiusM)
  const adjustments = useProjectStore(s => s.crossingAdjustmentsMs)
  const ignored = useProjectStore(s => s.ignoredCrossings)
  const excluded = useProjectStore(s => s.excludedLaps)
  const laps = useMemo(() => {
    if (!line || !sampler || !solution || mode === 'gps') return []
    const { crossings, excludedLapNumbers } = detectLapTiming(sampler.samples, line, radius,
      changed ? {} : adjustments, changed ? {} : ignored, changed ? {} : excluded)
    return lapTimesFromCrossings(crossings, sampler.samples, excludedLapNumbers).flatMap((time, i) => time === null ? [] : [{
      number: i+1, start: crossings[i], end: crossings[i+1],
      coverage: calibratedCoverage(sampler.calibratedSegments, crossings[i], crossings[i+1])
    }])
  }, [line, sampler, solution, mode, radius, changed, adjustments, ignored, excluded])
  const currentLap = laps.find(lap => cursor >= lap.start && cursor < lap.end)
  const logTime = draft ? (cursor - draft.offsetMs) / scaleFor(draft.log, draft.driftMs) : 0
  return <dialog className="sources" ref={ref} aria-busy={busy} onCancel={e => { e.preventDefault(); if (!busy) close() }} onKeyDown={e => e.stopPropagation()}>
    <header><h2>{t('Sources')}</h2><button aria-label={t('Close')} disabled={busy} onClick={close}>×</button></header>
    <section inert={busy}>
      <div className="sources__row">
        <div className="sources__name"><b>{first.fileName}</b><small>{t('Camera')} · {camera.samples.length ? camera.gpsStream : t('No GPS')} · {original.accel.length} ACCL · {original.gyro.length} GYRO</small></div>
        <button disabled={busy} onClick={pick}>{t(draft ? 'Replace VBO' : 'Attach VBO')}</button>
      </div>
      {!draft && <p>{t('Choose a VBO file to pair with this video.')}</p>}
      {draft && <>
        <div className="sources__row">
          <div className="sources__name"><b>{draft.log.fileName}</b><small>{stats?.hz.toFixed(1)} Hz · {draft.log.samples.length} {t('GPS points')} · {t('Rejected rows')} {draft.log.rows - draft.log.samples.length}</small></div>
          <button onClick={() => { setDraft(undefined); setNotice('') }}>{t('Remove VBO')}</button>
        </div>
        <div className="sources__grid">
          <label>{t('GPS and speed')}
            <select value={showVbo ? 'log' : 'camera'} onChange={e => change({ useLog: e.target.value === 'log',
              gSource: e.target.value === 'camera' && draft.gSource === 'recorded' ? 'gps' : draft.gSource })}>
              <option value="log">VBO</option>
              <option disabled={!camera.samples.length} value="camera">{t('Camera GPS')}</option>
            </select>
          </label>
          {mode === 'legacy' && <label>{t('G-force')}
            <select value={draft.gSource} onChange={e => change({ gSource: e.target.value as GSource })}>
              <option value="camera" disabled={!original.accel.length}>{t('Camera IMU')}</option>
              <option value="recorded" disabled={!canReadG || !showVbo}>{t('VBO G channels')}</option>
              <option value="gps">{t('GPS estimate')}</option>
            </select>
          </label>}
        </div>
      </>}
      {showVbo && draft && <>
        {mode === 'legacy' && draft.gSource === 'recorded' && <div className="sources__grid sources__polarity">
          <label><input type="checkbox" checked={!!draft.invertLateralG}
            onChange={e => change({ invertLateralG: e.target.checked })} />{t('Invert VBO lateral G')}</label>
          <label><input type="checkbox" checked={!!draft.invertLongitudinalG}
            onChange={e => change({ invertLongitudinalG: e.target.checked })} />{t('Invert VBO longitudinal G')}</label>
        </div>}
        <h3>{t('Time alignment')}</h3>
        <div className="sources__grid">
          <label>{t('Offset (ms)')}<input type="number" step="any" value={draft.offsetMs} onChange={e => change({ offsetMs: Number(e.target.value) })} /></label>
          <label>{t('End drift (ms)')}<input type="number" step="any" value={draft.driftMs} onChange={e => change({ driftMs: Number(e.target.value) })} /></label>
        </div>
        <small>{t('Positive offset moves the log later. End drift adds a linear correction over the full log.')}</small>
        <div className="sources__buttons">
          {[-1, 1].map(sign => <button key={sign} onClick={() => change({ offsetMs: Number((draft.offsetMs + sign * frame).toFixed(4)) })}>
            {sign < 0 ? '−1' : '+1'} {t('frame')}</button>)}
          <button onClick={() => change({ offsetMs: Math.round(cursor) })}>{t('Start log here')}</button>
          <button onClick={() => change({ offsetMs: 0, driftMs: 0 })}>{t('Reset sync')}</button>
        </div>
        <div className="sources__buttons">
          <button disabled={!camera.samples.length} onClick={sync}>{t('Match speeds')}</button>
          <button disabled={!first.recordedUtcMs} onClick={() => change({ offsetMs: clockOffset(draft.log, first.recordedUtcMs!) },
            t('Clock hint only. Check alignment before applying.'))}>{t('Use video timestamp')}</button>
        </div>
      </>}
      <h3>{t('G-force calculation')}</h3>
      <div className="sources__grid">
        <label>{t('G-force mode')}
          <select value={mode} onChange={e => { setMode(e.target.value as typeof mode); setNotice('') }}>
            <option value="legacy">{t(MODE_LABEL.legacy)}</option>
            {MOTION_MODES.map(m => <option key={m} value={m}>{t(MODE_LABEL[m])}</option>)}
          </select>
        </label>
        <div className="sources__buttons">
          {(!archive?.length || archive.length < imported.clips.length) &&
            <button onClick={readArchive}>{t('Read IMU from original clips')}</button>}
          <button disabled={!chosen?.samples.length || mode === 'legacy' || mode === 'gps' || !archive?.length} onClick={() => void analyze(false)}>{t('Analyze motion')}</button>
        </div>
      </div>
      {!!archive?.length && <small>{t('High-rate samples')} · {channels('accel',20).toLocaleString()} ACCL · {channels('gyro',20).toLocaleString()} GYRO · {channels('cori',24).toLocaleString()} CORI</small>}
      {chosen && !points.length && mode !== 'legacy' && <p>{t('No GPS coverage. Choose a GPS source to calculate G-force in this mode.')}</p>}
      {mode !== 'legacy' && mode !== 'gps' && <p>{t('Motion results depend on GPS and are estimates with helmet-mounted cameras.')}</p>}
      {mode === 'auto' && <small>{t('Automatic mode blends consistent readings and uses GPS when they conflict or calibration is unavailable.')}</small>}
      {mode !== 'auto' && mode !== 'legacy' && mode !== 'gps' && <small>{t('G-force is hidden outside calibrated segments.')}</small>}
      {mode !== 'legacy' && mode !== 'gps' && solution && <p role="status">{segments.length
        ? <>{t('Calibrated coverage')} {(coverage*100).toFixed(1)}% · {segments.length} {t('Segments')} · {rates.join(' / ')} Hz</>
        : t('No segment passed calibration. Check IMU availability, GPS and driving movement.')}</p>}
      {!!laps.length && <details className="sources__laps"><summary>{t('Calibrated coverage per lap')}</summary>
        <div className="sources__metrics">{laps.map(lap => <span key={lap.number}>{t('Lap')} {lap.number}
          <b>{(lap.coverage*100).toFixed(1)}%</b></span>)}</div>
        <small>{t('Coverage counts accepted time. Automatic mode may still use GPS within a segment.')}</small>
      </details>}
      {!!segments.length && <details className="sources__fits"><summary>{t('Calibration details')}</summary>
        <small>{t('GPS correlation, lateral / longitudinal. A dash means too little variation or no saved score.')}</small>
        <table><thead><tr>{['Video time', 'G-force mode', 'Input rate', 'Held-out blocks', 'Output segment', 'IMU offset'].map(label => <th key={label}>{t(label)}</th>)}</tr></thead>
          <tbody>{segments.map(s => <tr key={s.startMs}>
            <td>{(s.startMs/1000).toFixed(1)}–{(s.endMs/1000).toFixed(1)} s</td><td>{t(MODE_LABEL[s.method])}</td><td>{Math.round(s.hz)} Hz</td>
            <td>{correlation(s.lateralCorrelation)} / {correlation(s.longitudinalCorrelation)}</td>
            <td>{correlation(s.outputLateralCorrelation)} / {correlation(s.outputLongitudinalCorrelation)}</td>
            <td>{s.lagMs === null ? '—' : s.lagMs + ' ms'}</td>
          </tr>)}</tbody>
        </table>
      </details>}
      {notice && <p role="status">{notice}</p>}
      {!chosen && draft && <p role="alert">{t(scaleFor(draft.log, draft.driftMs) <= 0
        ? 'Invalid clock adjustment.' : 'No overlap. Adjust the VBO offset.')}</p>}
      {source && <div className="sources__metrics sources__current">
        <span>{t('G-force at cursor')} <b>{t(SOURCE_LABEL[source])}</b></span>
        {currentLap && <span>{t('Lap')} {currentLap.number} · {((cursor-currentLap.start)/1000).toFixed(3)} s</span>}
      </div>}
      {!!points.length && <>
        <div className="sources__row">
          <span style={{color:'#63ccef'}}>{t('Camera')} · {readout(camera.samples)}</span>
          {showVbo && <span style={{color:'#ffae64'}}>VBO · {readout(points)}</span>}
        </div>
        <svg viewBox="0 0 640 100" className="sources__chart">
          {[25, 50, 75].map(y => <path key={y} d={'M0 '+ y +'h640'} stroke="#ffffff15" />)}
          <Trace points={camera.samples} color="#63ccef" duration={duration} now={cursor} peak={peak} />
          {showVbo && <Trace points={points} color="#ffae64" duration={duration} now={cursor} peak={peak} />}
        </svg>
        <input aria-label={t('Show speed at playhead')} type="range" min={0} max={duration} step={1} value={cursor}
          onChange={e => setCursor(Number(e.target.value))} />
        <small>{t('Camera time')} {(cursor / 1000).toFixed(3)} s {showVbo && ' · '+t('Log time')+' '+(logTime/1000).toFixed(3)+' s'}</small>
        <div className="sources__metrics">
          <span>{t('GPS coverage')} <b>{(report.coverage*100).toFixed(1)}%</b></span>
          <span>{t('Gaps')} <b>{report.breaks}</b></span>
          <span>{t('Max interval')} <b>{(report.longest/1000).toFixed(3)} s</b></span>
        </div>
      </>}
    </section>
    <footer>
      {busy && <span role="status">{t('Processing telemetry…')}</span>}
      <button disabled={busy} onClick={close}>{t('Cancel')}</button>
      <button className="sources__apply" disabled={!chosen || busy} onClick={() => void analyze(true)}>{t('Apply')}</button>
    </footer>
  </dialog>
}
