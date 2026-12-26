import { describe, expect, it } from 'vitest'
import { telemetryDataSchema } from '../../shared/project/schema'
import { attachLog, selectSource } from '../../shared/telemetry/external'
import { GRAVITY_MPS2 as G, buildManualCalibration } from '../../shared/telemetry/imuCalibration'
import { calibratedCoverage, validatedSegments } from '../../shared/telemetry/motionQuality'
import { createTelemetrySampler } from '../../shared/telemetry/sampleAt'
import { stitchClipTelemetry } from '../../shared/telemetry/stitchClips'
import type { TelemetryData, TelemetrySample } from '../../shared/types'
import { archiveImu, unpackImu } from './archiveImu'
import { estimateMotion, rotate } from './motion'
import { offlineOrientation } from './vqf'

const durationMs = 48000
const tilt = 0.5
const tilted: [number, number, number, number] = [Math.cos(tilt/2), -Math.sin(tilt/2), 0, 0]

function fixture({ dynamic = false, lag = 0, steady = false, gap = false } = {}): TelemetryData {
  const heading = (t: number) => 0.55*Math.sin(1.43*t)+0.25*Math.sin(2.73*t)
  const speed = (t: number) => steady ? 10 : t < 3 ? 0 : 10+1.4*Math.sin(1.7*t)+0.8*Math.sin(3.31*t)
  const gt = (t: number) => ({
    h: heading(t),
    lon: t < 3.1 ? 0 : (speed(t+0.001)-speed(t-0.001))/0.002,
    lat: t < 3.1 ? 0 : speed(t)*(heading(t+0.001)-heading(t-0.001))/0.002
  })
  const samples: TelemetrySample[] = []
  let lat = 40, lon = 116
  for (let cts=0;cts<durationMs;cts+=50) {
    const t=cts/1000, v=speed(t), h=heading(t)
    lat+=v*Math.cos(h)*0.05/111195
    lon+=v*Math.sin(h)*0.05/(111195*Math.cos(lat*Math.PI/180))
    if (!gap || cts<20500 || cts>=22400) samples.push({ cts, lat, lon, altitude: 0, speed2D: v, speed3D: v, headingDeg: h*180/Math.PI })
  }
  const acc: {cts:number;value:number[]}[] = [], gyro: typeof acc = []
  for (let cts=0;cts<durationMs;cts+=10) {
    if (gap && cts>=20500 && cts<22400) continue
    const t=(cts-lag)/1000, p=gt(t)
    if (dynamic) {
      const angle=tilt*Math.sin(t*1.25)
      const world: [number, number, number] = [p.lon*Math.sin(p.h)+p.lat*Math.cos(p.h), p.lon*Math.cos(p.h)-p.lat*Math.sin(p.h), G]
      acc.push({cts,value:rotate([Math.cos(angle/2),-Math.sin(angle/2),0,0],world)})
      gyro.push({cts,value:[1.25*tilt*Math.cos(t*1.25),0,0]})
    } else acc.push({cts,value:rotate(tilted,[p.lon,-p.lat,G])})
  }
  const archive=archiveImu({a:{'device name':'GoPro HERO8',streams:{ACCL:{samples:acc},GYRO:{samples:gyro}}}},durationMs)!
  return { videoDurationMs: durationMs, deviceName: 'GoPro HERO8', gpsStream: 'GPS5', samples,
    accel: acc.filter((_,i)=>i%10===0).map(p=>({cts:p.cts,x:p.value[0],y:p.value[1],z:p.value[2]})), gyro: [], gravity: [], imuArchive: [archive] }
}

describe('archived motion', () => {
  it('round-trips empty optional channels and rejects malformed records', () => {
    const t = fixture(), part = t.imuArchive![0]
    expect(telemetryDataSchema.parse(JSON.parse(JSON.stringify(t)))).toEqual(t)
    expect(unpackImu(part,'gyro')).toEqual([])
    expect(unpackImu(part,'cori')).toEqual([])
    expect(telemetryDataSchema.safeParse({...t, imuArchive: [{...part, accel: 'YQ=='}]}).success).toBe(false)
    const payload = Buffer.from(part.accel,'base64')
    payload.writeDoubleLE(NaN,20)
    expect(() => unpackImu({...part, accel: payload.toString('base64')},'accel')).toThrow('Invalid IMU sample')
  })

  it('removes the gravity direction from a statically tilted camera', () => {
    const t=fixture(), result=estimateMotion(t,'static')
    expect(result.segments).toHaveLength(1)
    const [s]=result.segments
    expect(s.restSeconds).toBeGreaterThan(2)
    expect(s.lateralCorrelation).toBeGreaterThan(0.95)
    expect(s.longitudinalCorrelation).toBeGreaterThan(0.95)
    expect(s.up[1]).toBeCloseTo(Math.sin(tilt),5)
    expect(s.up[2]).toBeCloseTo(Math.cos(tilt),5)
    expect(estimateMotion(t,'auto').segments[0].method).toBe('static')
  })

  it('corrects a rotating camera and recovers a known delayed IMU signal', () => {
    const t=fixture({dynamic:true,lag:400}), result=estimateMotion(t,'vqf')
    expect(result.segments).toHaveLength(1)
    const [s]=result.segments
    expect(Math.abs(s.lagMs!-400)).toBeLessThanOrEqual(50)
    expect(s.lagMs).not.toBeNull()
    expect(s.lateralCorrelation).toBeGreaterThan(0.9)
    expect(s.longitudinalCorrelation).toBeGreaterThan(0.9)
    expect(estimateMotion(t,'fused').segments[0].method).toBe('fused')
  })

  it('rejects constant-speed ambiguity and requires GPS', () => {
    const t=fixture({dynamic:true,steady:true})
    expect(estimateMotion(t,'auto').segments).toEqual([])
    expect(estimateMotion({...t,samples:[]},'vqf').segments).toEqual([])
    expect(estimateMotion(t,'cori').segments).toEqual([])
  })

  it('keeps coverage and averaging separate across GPS/IMU dropouts and chapters', () => {
    const t=fixture({dynamic:true,gap:true})
    const stitched = stitchClipTelemetry([{telemetry:t,durationMs},{telemetry:t,durationMs}])
    const motion=estimateMotion(stitched,'vqf')
    expect(motion.segments).toHaveLength(4)
    expect(telemetryDataSchema.safeParse({...stitched,motion}).success).toBe(true)
    const read=createTelemetrySampler({...stitched,motion})
    for (const cts of [21000,durationMs,durationMs+21000]) {
      expect(read.hasGForceAt(cts)).toBe(false)
      expect(read.gForceHistoryAt(cts,3000)).toEqual([])
    }
    const second=motion.segments[2]
    expect(second.startMs).toBeGreaterThan(durationMs)
    expect(read.gForceHistoryAt(second.startMs+300,10000).every(p=>p.cts>=second.startMs)).toBe(true)
  })

  it('uses GPS in auto gaps, keeps legacy/manual readings and invalidates an obsolete fit after a source change', () => {
    const t=fixture({dynamic:true}), motion=estimateMotion(t,'auto'), segment=motion.segments[0]
    const read=createTelemetrySampler({...t,motion})
    const fallback=createTelemetrySampler({...t,motion:{mode:'gps',segments:[]}})
    const active=segment.startMs+350
    const uncovered=segment.endMs+100
    expect(read.gForceAt(active)).not.toEqual(fallback.gForceAt(active))
    expect(read.gForceAt(uncovered)).toEqual(fallback.gForceAt(uncovered))
    const trail=read.gForceHistoryAt(uncovered,5000)
    expect(trail.length).toBeGreaterThan(0)
    expect(trail.some(p=>p.cts<segment.endMs)).toBe(true)
    expect(trail.some(p=>p.cts>segment.endMs)).toBe(true)
    for (const { cts, ...g } of trail) expect(g).toEqual(read.gForceAt(cts))
    for (const smoothing of [0, 800, 0]) {
      const history = read.gForceHistoryAt(uncovered, 1500, undefined, smoothing)
      expect(history.some(p => p.cts < segment.endMs)).toBe(true)
      for (const { cts, ...g } of history) expect(g).toEqual(read.gForceAt(cts, smoothing))
    }
    const legacy=createTelemetrySampler(t), manual=buildManualCalibration(2,1,false,false,false)
    expect(legacy.gForceAt(active,200,manual)).not.toEqual(legacy.gForceAt(active))
    expect(read.gForceAt(active,200,manual)).toEqual(read.gForceAt(active,200))
    const selected={...t,motion}, log=attachLog(t,{fileName:'fixture.vbo',startUtcMs:0,rows:t.samples.length,samples:t.samples})
    expect(selectSource(selected,{...log,useLog:false}).motion).toBe(motion)
    const fromLog=selectSource(selected,log)
    expect(fromLog.motion).toBeUndefined()
    const fitted={...fromLog,motion}
    expect(selectSource(fitted,{...log,gSource:'recorded'}).motion).toBe(motion)
    expect(selectSource(fitted,{...log,offsetMs:100}).motion).toBeUndefined()
    expect(selectSource(fitted,{...log,driftMs:100}).motion).toBeUndefined()
  })

  it('rejects a locally reversed axis even with a high held-out score and reports output separately', () => {
    const t = fixture({dynamic:true}), [s] = estimateMotion(t, 'vqf').segments
    const points = s.points.map(p => p.cts >= 16000 && p.cts < 24000 ? { ...p, longitudinalG: -p.longitudinalG } : p)
    const kept = validatedSegments({ ...s, points }, s.points)
    expect(kept).toHaveLength(2)
    expect(calibratedCoverage(kept, 18000, 22000)).toBe(0)
    expect(calibratedCoverage(kept, 8000, 12000)).toBe(1)
    expect(calibratedCoverage(kept, kept[0].endMs-500, kept[0].endMs+500)).toBe(0.5)
    expect(kept[0].longitudinalCorrelation).toBe(s.longitudinalCorrelation)
    expect(kept[0].outputLateralCorrelation).toBeCloseTo(1)
    const flat = points.map(p => ({ ...p, longitudinalG: 0 }))
    expect(validatedSegments({ ...s, points: flat }, flat)[0].outputLongitudinalCorrelation).toBeNull()
    expect(validatedSegments({ ...s, points: flat.map(p => ({ ...p, lateralG: p.lateralG+0.6 })) }, flat)).toEqual([])
  })

  it('fades consistent auto boundaries, vetoes reversals in older fits and isolates GPS outages', () => {
    const t = fixture({dynamic:true}), [s] = estimateMotion(t, 'auto').segments
    const gps = createTelemetrySampler({...t, motion:{mode:'gps',segments:[]}})
    const points = s.points.map(({cts}) => {
      const g = gps.gForceAt(cts)
      return { cts, ...g, longitudinalG: cts >= 16000 && cts < 24000 ? -g.longitudinalG : g.longitudinalG + 0.06 }
    })
    const legacy = { ...s, outputLateralCorrelation: undefined, outputLongitudinalCorrelation: undefined, points }
    const input = telemetryDataSchema.parse({...t, motion:{mode:'auto',segments:[legacy]}})
    const read = createTelemetrySampler(input)
    expect(read.gForceSourceAt(20000)).toBe('gps')
    expect(read.gForceAt(20000)).toEqual(gps.gForceAt(20000))
    const start = read.calibratedSegments[0].startMs
    expect(read.gForceSourceAt(start)).toBe('gps')
    expect(read.gForceSourceAt(start+200)).toBe('blend')
    for (let ms = start-40; ms <= start+480; ms+=40) {
      const residual = (time: number) => read.gForceAt(time).longitudinalG - gps.gForceAt(time).longitudinalG
      expect(Math.abs(residual(ms+40)-residual(ms))).toBeLessThan(0.05)
    }
    const gap = createTelemetrySampler({...input, samples: t.samples.filter(p => p.cts < 12000 || p.cts >= 15000)})
    expect(gap.hasGForceAt(13000)).toBe(false)
    expect(gap.gForceSourceAt(13000)).toBe('unavailable')
    expect(gap.gForceHistoryAt(13000, 5000)).toEqual([])
    expect(gap.gForceHistoryAt(15000, 5000).map(p=>p.cts)).toEqual([15000])
  })

  it('rotates the measured gravity back to vertical on a stationary incline', () => {
    const n=1000, a=rotate(tilted,[0,0,G]), accel=new Float64Array(3*n)
    for (let i=0;i<n;i++) accel.set(a,3*i)
    const q=offlineOrientation(new Float64Array(3*n),accel,100)
    const last = q.slice(-4)
    const [x,y,z]=rotate([last[0],last[1],last[2],last[3]],a)
    expect(x).toBeCloseTo(0,8)
    expect(y).toBeCloseTo(0,5)
    expect(z).toBeCloseTo(G,8)
  })
})
