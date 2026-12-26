import { useEffect, useMemo, useRef, useState } from 'react'
import type { ExternalSources, GSource, ImportResult, TelemetrySample } from '@shared/types'
import { attachLog, cameraTrack, clockOffset, matchSpeeds, quality, scaleFor, selectSource, speedAt } from '@shared/telemetry/external'
import { t, translatedError } from '../i18n'
import { useProjectStore } from '../store/projectStore'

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
      if (draft) return selectSource(original, draft)
      const next = { ...original, ...camera }
      delete next.sources
      return next
    } catch { return null }
  }, [draft, original, camera])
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
  const logTime = draft ? (cursor - draft.offsetMs) / scaleFor(draft.log, draft.driftMs) : 0
  return <dialog className="sources" ref={ref} onCancel={close} onKeyDown={e => e.stopPropagation()}>
    <header><h2>{t('Sources')}</h2><button aria-label={t('Close')} onClick={close}>×</button></header>
    <section>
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
          <label>{t('G-force')}
            <select value={draft.gSource} onChange={e => change({ gSource: e.target.value as GSource })}>
              <option value="camera" disabled={!original.accel.length}>{t('Camera IMU')}</option>
              <option value="recorded" disabled={!canReadG || !showVbo}>{t('VBO G channels')}</option>
              <option value="gps">{t('GPS estimate')}</option>
            </select>
          </label>
        </div>
      </>}
      {showVbo && draft && <>
        {draft.gSource === 'recorded' && <div className="sources__grid sources__polarity">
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
      {notice && <p role="status">{notice}</p>}
      {!chosen && draft && <p role="alert">{t(scaleFor(draft.log, draft.driftMs) <= 0
        ? 'Invalid clock adjustment.' : 'No overlap. Adjust the VBO offset.')}</p>}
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
      <button onClick={close}>{t('Cancel')}</button>
      <button className="sources__apply" disabled={!chosen || busy} onClick={() => chosen && apply({ ...imported, telemetry: chosen }, changed)}>{t('Apply')}</button>
    </footer>
  </dialog>
}
