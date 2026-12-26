import type { ImuSample, MotionMethod, MotionMode, MotionSegment, MotionSolution, TelemetryData, TelemetrySample } from '../../shared/types'
import { canConnectGpsSamples } from '../../shared/telemetry/gpsContinuity'
import { findBracketIndex } from '../../shared/telemetry/interpolate'
import { GRAVITY_MPS2 as G } from '../../shared/telemetry/imuCalibration'
import { validatedSegments } from '../../shared/telemetry/motionQuality'
import { unpackImu, type QuaternionSample } from './archiveImu'
import { offlineOrientation } from './vqf'

type Vec = [number, number, number]
type Quat = [number, number, number, number]
const UP: Vec = [0, 0, 1]
const dot = (a: Vec, b: Vec): number => a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
const cross = (a: Vec, b: Vec): Vec => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]
const scale = (v: Vec, k: number): Vec => [v[0]*k, v[1]*k, v[2]*k]
const add = (a: Vec, b: Vec): Vec => [a[0]+b[0], a[1]+b[1], a[2]+b[2]]
const unit = (v: Vec): Vec => scale(v, 1 / (Math.hypot(...v) || 1))
const xyz = (s: ImuSample): Vec => [s.x, s.y, s.z]
const wxyz = (s: QuaternionSample): Quat => [s.w, s.x, s.y, s.z]
const lerp = (a: number, b: number, f: number): number => a+(b-a)*f

export function rotate(q: Quat, v: Vec): Vec {
  const axis: Vec = [q[1], q[2], q[3]]
  const t = scale(cross(axis, v), 2)
  return add(v, add(scale(t, q[0]), cross(axis, t)))
}
const inverse = (q: Quat): Quat => [q[0], -q[1], -q[2], -q[3]]

function runs<T extends { cts: number }>(samples: T[], connects: (a: T, b: T) => boolean): T[][] {
  const out: T[][] = []
  let start = 0
  for (let i = 1; i <= samples.length; i++) {
    if (i === samples.length || !connects(samples[i-1], samples[i])) {
      if (i-start >= 2) out.push(samples.slice(start, i))
      start = i
    }
  }
  return out
}

function sample<T extends { cts: number }, V>(ts: T[], cts: number, interpolate: (a: T,b: T,f: number) => V): V | null {
  if (!ts.length || cts < ts[0].cts || cts > ts[ts.length-1].cts) return null
  const i = findBracketIndex(ts, cts), a = ts[i], b = ts[i+1]
  return b ? interpolate(a, b, (cts-a.cts)/(b.cts-a.cts)) : interpolate(a, a, 0)
}

const interpolateVec = (a: ImuSample,b: ImuSample,f: number): Vec => [lerp(a.x,b.x,f),lerp(a.y,b.y,f),lerp(a.z,b.z,f)]
function interpolateQuat(a: QuaternionSample,b: QuaternionSample,f: number): Quat {
  const qa = wxyz(a), qb = wxyz(b)
  const sign = qa.reduce((s,v,i) => s+v*qb[i], 0) < 0 ? -1 : 1
  const out = qa.map((v,i) => lerp(v,sign*qb[i],f)) as Quat
  const norm = Math.hypot(...out)
  return out.map(v => v/norm) as Quat
}

interface Ref { cts: number; heading: number; lon: number; lat: number }
function gpsReference(points: TelemetrySample[]): Ref[][] {
  const result: Ref[][] = []
  for (const run of runs(points, (a,b) => b.cts-a.cts <= 750 && canConnectGpsSamples(a,b))) {
    const pos = (t: number) => sample(run,t,(a,b,f) => ({ x: lerp(a.lon,b.lon,f), y: lerp(a.lat,b.lat,f), speed: lerp(a.speed2D,b.speed2D,f),
      course: a.headingDeg !== undefined && b.headingDeg !== undefined
        ? a.headingDeg + f * ((((b.headingDeg-a.headingDeg+180)%360)+360)%360-180) : null }))!
    const course = (t: number) => {
      const center = pos(t)
      if (center.course !== null) return center.course * Math.PI / 180
      const a = pos(t-250), b = pos(t+250)
      const dx = (b.x-a.x)*Math.cos(center.y*Math.PI/180), dy = b.y-a.y
      return Math.hypot(dx,dy) > 0.000005 ? Math.atan2(dx,dy) : null
    }
    let refs: Ref[] = []
    const flush = () => { if (refs.length > 1) result.push(refs); refs = [] }
    for (let t = Math.ceil((run[0].cts+550)/100)*100; t <= run.at(-1)!.cts-550; t+=100) {
      const a = pos(t-300), b = pos(t+300), mid = pos(t), h = course(t), ha = course(t-300), hb = course(t+300)
      if (Math.min(a.speed,b.speed,mid.speed) < 3 || h === null || ha === null || hb === null) { flush(); continue }
      const delta = Math.atan2(Math.sin(hb-ha), Math.cos(hb-ha))
      const lat = mid.speed*delta/0.6, lon = (b.speed-a.speed)/0.6
      if (Math.abs(lat)>3*G || Math.abs(lon)>2*G) { flush(); continue }
      refs.push({ cts:t, heading:h, lon, lat })
    }
    flush()
  }
  return result
}

interface Plane { cts: number; x: number; y: number }
interface Fit { angle: number; lateral: number; longitudinal: number; score: number }
const project = (x: number, y: number, heading: number) => [x*Math.cos(heading)+y*Math.sin(heading), y*Math.cos(heading)-x*Math.sin(heading)]
const LAG_LIMIT = 1200

function fitAlignment(stream: Plane[], refs: Ref[], dynamic: boolean) {
  // Use identical support for every lag. Separate the heading fit, timing
  // search and reported agreement into disjoint time blocks.
  const from = stream[0].cts, to = stream.at(-1)!.cts
  const valid = refs.filter(p => p.cts >= from+LAG_LIMIT && p.cts <= to-LAG_LIMIT)
  const [train,tune,check] = [0,1,2].map(k=>valid.filter(p=>Math.floor((p.cts-from)/5000)%3===k))
  if (Math.min(train.length,tune.length,check.length)<30) return null
  const evaluate = (lag: number, validation: Ref[]): Fit => {
    const measurement = (p: Ref) => sample(stream,p.cts+lag,(a,b,f) => project(lerp(a.x,b.x,f),lerp(a.y,b.y,f),dynamic?p.heading:0))!
    let real=0, imag=0
    for (const p of train) {
      const [x,y] = measurement(p)
      real += x*p.lon+y*p.lat
      imag += y*p.lon-x*p.lat
    }
    const angle = Math.atan2(imag,real)
    let n=0, ax=0, ay=0, bx=0, by=0, axx=0, ayy=0, bxx=0, byy=0, abx=0, aby=0
    for (const p of validation) {
      const [u,v] = measurement(p), [x,y] = project(u,v,angle)
      n++; ax+=x; ay+=y; bx+=p.lon; by+=p.lat; axx+=x*x; ayy+=y*y; bxx+=p.lon*p.lon; byy+=p.lat*p.lat; abx+=x*p.lon; aby+=y*p.lat
    }
    const corr = (a:number,b:number,aa:number,bb:number,ab:number) => {
      const da = aa/n-(a/n)**2, db = bb/n-(b/n)**2
      return Math.min(da,db)<0.25 ? -1 : Math.max(-1,Math.min(1,(ab/n-a*b/(n*n))/Math.sqrt(da*db)))
    }
    const longitudinal=corr(ax,bx,axx,bxx,abx), lateral=corr(ay,by,ayy,byy,aby)
    return {angle, lateral, longitudinal, score:(longitudinal+lateral)/2}
  }
  const grid = Array.from({length: 2*LAG_LIMIT/50+1},(_,i) => ({lag:i*50-LAG_LIMIT,fit:evaluate(i*50-LAG_LIMIT, tune)}))
  const best = grid.reduce((a,b) => a.fit.score >= b.fit.score ? a : b)
  const unique = Math.abs(best.lag)<LAG_LIMIT && !grid.some(p => Math.abs(p.lag-best.lag)>=300 && p.fit.score>best.fit.score-0.018)
  const lag = unique ? best.lag : 0
  const fit = evaluate(lag, check)
  if (fit.lateral < 0.50 || fit.longitudinal < 0.50 || fit.score < 0.60) return null
  return { ...fit, lag, lagMs: unique ? lag : null }
}

function medianStep(samples: ImuSample[]): number {
  const steps = samples.slice(1).map((p,i) => p.cts-samples[i].cts).sort((a,b)=>a-b)
  return steps[Math.floor(steps.length/2)] ?? Infinity
}

interface Grid { start: number; hz: number; accel: Float64Array; gyro: Float64Array }
function makeGrid(a: ImuSample[], g: ImuSample[], hz: number): Grid | null {
  if (a.length<2 || g.length<2) return null
  const start = Math.max(a[0].cts,g[0].cts), end = Math.min(a.at(-1)!.cts,g.at(-1)!.cts)
  if (end-start<10000) return null
  const n = Math.floor((end-start)*hz/1000)+1
  if (n>1_000_000) throw Error('IMU segment is too long')
  const accel = new Float64Array(3*n), gyro = new Float64Array(3*n)
  for (let i=0;i<n;i++) {
    const t = Math.min(end,start+i*1000/hz)
    accel.set(sample(a,t,interpolateVec)!,3*i)
    gyro.set(sample(g,t,interpolateVec)!,3*i)
  }
  return {start,hz,accel,gyro}
}

interface Frame { cts: number; v: Vec }
function bodyFrames(grid: Grid, quats: Float64Array): Frame[] {
  const frames: Frame[] = []
  for (let i=0;i<grid.accel.length/3;i++) {
    const q: Quat = [quats[4*i], quats[4*i+1], quats[4*i+2], quats[4*i+3]]
    const a: Vec = [grid.accel[3*i],grid.accel[3*i+1],grid.accel[3*i+2]]
    frames.push({cts:grid.start+i*1000/grid.hz,v:rotate(q,a)})
  }
  return frames
}

// Use CORI only when its relative rotations agree with the six-axis solution.
// CORI supplies relative rotation. Anchor its up direction to the VQF
// gravity estimate, since CORI's reference frame can tilt over time.
function nativeFrames(grid: Grid, cori: QuaternionSample[], vqf: Float64Array): { frames: Frame[]; up: Vec } | null {
  const n = grid.accel.length/3
  const quats = new Float64Array(n*4)
  const checks: Frame[] = []
  let nativeFirst: Quat | undefined, vqfFirst: Quat | undefined, motion=0, error=0
  for (let i=0;i<n;i++) {
    const q = sample(cori,grid.start+i*1000/grid.hz,interpolateQuat)
    if (!q) return null
    quats.set(q,4*i)
    if (i % Math.round(grid.hz/5) !== 0) continue
    const ref: Quat = [vqf[4*i],vqf[4*i+1],vqf[4*i+2],vqf[4*i+3]]
    checks.push({cts:grid.start+i*1000/grid.hz,v:rotate(q,rotate(inverse(ref),UP))})
    if (nativeFirst && vqfFirst) {
      for (const v of [[1,0,0],[0,1,0],UP] as Vec[]) {
        const a = rotate(inverse(q),rotate(nativeFirst,v)), b = rotate(inverse(ref),rotate(vqfFirst,v))
        const diff = add(a,scale(b,-1)), change = add(b,scale(v,-1))
        error+=dot(diff,diff); motion+=dot(change,change)
      }
    }
    nativeFirst=q; vqfFirst=ref
  }
  if (motion<0.25 || error/motion>0.16) return null
  // A gradual tilt is observable through gravity. A sudden disagreement
  // (e.g. a stream reset) cannot be safely corrected by smoothing.
  const level=checks.map((p,i)=>({cts:p.cts,v:unit(checks.slice(Math.max(0,i-4),i+5)
    .reduce((v,c)=>add(v,c.v),[0,0,0] as Vec))}))
  if (checks.filter((p,i)=>dot(p.v,level[i].v)<Math.cos(8*Math.PI/180)).length>checks.length*.10) return null
  const up=level[0].v
  if (level.some(p=>dot(up,p.v)<0.25)) return null
  const frames=bodyFrames(grid,quats).map(p=> {
    const source=sample(level,Math.min(p.cts,level.at(-1)!.cts),(a,b,f)=>
      unit(add(scale(a.v,1-f),scale(b.v,f))))!
    // Rodrigues formula for the shortest rotation from source up to anchor up.
    const axis=cross(source,up), v=cross(axis,p.v)
    return {cts:p.cts,v:add(p.v,add(v,scale(cross(axis,v),1/(1+dot(source,up)))))}
  })
  return { frames,up }
}

function estimateStaticUp(a: ImuSample[], gyro: ImuSample[], gps: TelemetrySample[]) {
  let rest: Vec = [0,0,0], count=0, restSeconds=0, prev=0
  const dirs: Vec[] = []
  for (const p of a) {
    const i = findBracketIndex(gps,p.cts)
    const lo=gps[i], hi=gps[i+1]
    if (!lo || !hi || hi.cts-lo.cts>750 || !canConnectGpsSamples(lo,hi) || p.cts<lo.cts || Math.max(lo.speed2D,hi.speed2D)>0.5) continue
    const g = gyro.length ? sample(gyro,p.cts,(x,y,f) => y.cts-x.cts<=200 ? interpolateVec(x,y,f) : null) : null
    if (gyro.length && (!g || Math.hypot(...g)>0.10)) continue
    const v=xyz(p)
    if (Math.abs(Math.hypot(...v)-G)>0.7) continue
    const dir=unit(v); rest=add(rest,dir); dirs.push(dir); count++
    if (prev && p.cts-prev<=100) restSeconds+=(p.cts-prev)/1000
    prev=p.cts
  }
  const up=unit(rest)
  return count>=10 && restSeconds>=1 && dirs.filter(v=>dot(v,up)<0.99).length<=count*.10 ? {up,restSeconds} : null
}

const FIT_BLOCK_MS = 48000

function solve(frames: Frame[], up: Vec, method: MotionMethod, hz: number, restSeconds: number, reference: Ref[][]): MotionSegment[] {
  const dynamic = method!=='static'
  const axis: Vec = Math.abs(up[0])<0.9 ? [1,0,0] : [0,1,0]
  const seed = unit(add(axis,scale(up,-dot(axis,up)))), right = cross(seed,up)
  // Moving average centered on the timestamp. Fit against GPS acceleration
  // with comparable bandwidth. Persist only the 10 Hz vehicle-plane readings.
  const plane: Plane[] = []
  let x=0,y=0,left=0,end=0
  for (let i=Math.ceil(hz*.22); i<frames.length-Math.ceil(hz*.22); i+=Math.max(1,Math.round(hz/25))) {
    const t=frames[i].cts
    while (end<frames.length && frames[end].cts<=t+220) { x+=dot(frames[end].v,seed); y+=dot(frames[end++].v,right) }
    while (left<end && frames[left].cts<t-220) { x-=dot(frames[left].v,seed); y-=dot(frames[left++].v,right) }
    plane.push({cts:t,x:x/(end-left),y:y/(end-left)})
  }
  if (plane.length<2) return []
  const output: MotionSegment[] = []
  // 6D yaw can drift over a long chapter. Refit on local windows and keep
  // those windows separate in the sampler. A short tail shares the last fit.
  const blockMs = FIT_BLOCK_MS
  for (let begin=0;begin<plane.length; ) {
    let end=begin+1
    while (end<plane.length && plane[end].cts-plane[begin].cts<blockMs) end++
    if (plane.at(-1)!.cts-plane[end-1].cts<16000) end=plane.length
    const local=plane.slice(begin,end)
    begin=end
    if (local.length<2) continue
    const start=local[0].cts, stop=local.at(-1)!.cts
    const runsHere=reference.filter(r=>r[0].cts<=stop && r.at(-1)!.cts>=start)
    const fit=fitAlignment(local,runsHere.flatMap(r=>r.filter(p=>p.cts>=start&&p.cts<=stop)),dynamic)
    if (!fit) continue
    for (const run of runsHere) {
      const points: MotionSegment['points'] = []
      const gps: MotionSegment['points'] = []
      for (const p of run) {
        if (p.cts<start || p.cts>stop) continue
        const projected=sample(local,p.cts+fit.lag,(a,b,f)=>project(lerp(a.x,b.x,f),lerp(a.y,b.y,f),fit.angle+(dynamic?p.heading:0)))
        if (!projected) continue
        const [lon,lat]=projected
        gps.push({cts:p.cts,lateralG:p.lat/G,longitudinalG:p.lon/G})
        const w=method==='fused' ? 0.25 : 0
        points.push({cts:p.cts,lateralG:lerp(lat,p.lat,w)/G,longitudinalG:lerp(lon,p.lon,w)/G})
      }
      if (points.length<2) continue
      output.push(...validatedSegments({method, startMs:points[0].cts,endMs:points.at(-1)!.cts,hz,restSeconds,lagMs:fit.lagMs,
        lateralCorrelation:fit.lateral,longitudinalCorrelation:fit.longitudinal,up,
        forward:add(scale(seed,Math.cos(fit.angle)),scale(right,Math.sin(fit.angle))),points},gps))
    }
  }
  return output
}

export function estimateMotion(telemetry: TelemetryData, mode: MotionMode): MotionSolution {
  const segments: MotionSegment[] = []
  if (mode==='gps' || !telemetry.imuArchive?.length || !telemetry.samples.length) return {mode,segments}
  for (const part of telemetry.imuArchive) {
    const gps = telemetry.samples.filter(p => p.cts>=part.startMs && p.cts<part.startMs+part.durationMs)
    const refs = gpsReference(gps)
    const accel=unpackImu(part,'accel'), gyro=unpackImu(part,'gyro')
    const hzA=1000/medianStep(accel), hzG=1000/medianStep(gyro)
    if (hzA<16) continue
    const as=runs(accel,(a,b)=> b.cts-a.cts<=Math.max(25,4000/hzA))
    const gs=hzG<40 ? [] : runs(gyro,(a,b)=>b.cts-a.cts<=Math.max(25,4000/hzG))
    const cs=mode==='cori' && /HERO8/i.test(telemetry.sources?.camera.deviceName ?? telemetry.deviceName) ? runs(unpackImu(part,'cori'),(a,b)=>b.cts-a.cts<=100) : []
    for (const a of as) {
      const before=segments.length
      if (mode!=='static') {
        for (const g of gs) {
          const hz=Math.min(200,Math.floor(Math.min(hzA,hzG)))
          if (hz<40) continue
          const grid=makeGrid(a,g,hz)
          if (!grid) continue
          const q=offlineOrientation(grid.gyro,grid.accel,grid.hz)
          if (mode==='cori') {
            for (const c of cs) {
              const sub=makeGrid(a,g.filter(p=>p.cts>=c[0].cts&&p.cts<=c.at(-1)!.cts),hz)
              if (!sub) continue
              const nativeQ=sub.start===grid.start && sub.accel.length===grid.accel.length ? q : offlineOrientation(sub.gyro,sub.accel,hz)
              const n = sub.accel.length/3
              for (let from=0; from<n;) {
                let to=Math.min(n,from+Math.round(hz*FIT_BLOCK_MS/1000))
                if (n-to<hz*16) to=n
                const native=nativeFrames({start:sub.start+from*1000/hz,hz,
                  accel:sub.accel.subarray(3*from,3*to),gyro:sub.gyro.subarray(3*from,3*to)},c,nativeQ.subarray(4*from,4*to))
                if (native) segments.push(...solve(native.frames,native.up,'cori',hz,0,refs))
                from=to
              }
            }
          } else segments.push(...solve(bodyFrames(grid,q),UP,mode==='fused'?'fused':'vqf',hz,0,refs))
        }
      }
      if (mode==='static' || (mode==='auto' && segments.length===before)) {
        const cal=estimateStaticUp(a,gyro,gps)
        if (cal) segments.push(...solve(a.map(p=>({cts:p.cts,v:xyz(p)})),cal.up,'static',hzA,cal.restSeconds,refs))
      }
    }
  }
  return {mode,segments:segments.sort((a,b)=>a.startMs-b.startMs)}
}


