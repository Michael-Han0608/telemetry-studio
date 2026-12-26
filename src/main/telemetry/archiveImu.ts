import type { RawGoProTelemetry } from '../../shared/telemetry/normalize'
import type { ImuArchive, ImuSample } from '../../shared/types'

export function archiveImu(raw: RawGoProTelemetry, durationMs: number): ImuArchive | undefined {
  for (const { streams } of Object.values(raw)) {
    if (!streams?.ACCL?.samples?.length) continue
    function pack(name: string, channels: number): string {
      const input = streams?.[name]?.samples ?? []
      const stride = 8 + channels * 4
      const bytes = Buffer.allocUnsafe(input.length * stride)
      let pos = 0, last = -Infinity
      for (const { cts, value } of input) {
        if (!Number.isFinite(cts) || cts < 0 || cts >= durationMs || cts <= last ||
          !Array.isArray(value) || value.length < channels) continue
        if (!value.slice(0, channels).every(x => Number.isFinite(x) && Math.abs(x) <= 10000)) continue
        if (channels === 4 && Math.abs(Math.hypot(...value.slice(0, 4)) - 1) > 0.05) continue
        bytes.writeDoubleLE(cts, pos)
        for (let i = 0; i < channels; i++) bytes.writeFloatLE(value[i], pos + 8 + i * 4)
        pos += stride
        last = cts
      }
      return bytes.toString('base64', 0, pos)
    }
    const accel = pack('ACCL', 3)
    if (accel) return { startMs: 0, durationMs, accel, gyro: pack('GYRO', 3), cori: pack('CORI', 4) }
  }
  return undefined
}

export interface QuaternionSample extends ImuSample { w: number }

export function unpackImu(part: ImuArchive, name: 'accel' | 'gyro'): ImuSample[]
export function unpackImu(part: ImuArchive, name: 'cori'): QuaternionSample[]
export function unpackImu(part: ImuArchive, name: 'accel' | 'gyro' | 'cori'): ImuSample[] {
  const bytes = Buffer.from(part[name], 'base64')
  const step = name === 'cori' ? 24 : 20
  const result: ImuSample[] = []
  if (bytes.length % step) throw Error('Invalid IMU record length')
  for (let i = 0; i < bytes.length; i += step) {
    const t = bytes.readDoubleLE(i)
    const cts = part.startMs + t
    const a = bytes.readFloatLE(i+8), b = bytes.readFloatLE(i+12), c = bytes.readFloatLE(i+16)
    if (!(t >= 0 && t < part.durationMs && cts > (result.at(-1)?.cts ?? -Infinity)) ||
        ![a,b,c].every(x => Number.isFinite(x) && Math.abs(x) <= 10000)) throw Error('Invalid IMU sample')
    if (name === 'cori') {
      // GPMF [w,x,y,z] to body→world in the ACCL/GYRO stream basis.
      const z = bytes.readFloatLE(i+20)
      const norm = Math.hypot(a,b,c,z)
      if (!(Math.abs(norm-1) <= 0.05)) throw Error('Invalid IMU quaternion')
      result.push({ cts, w: a/norm, x: c/norm, y: b/norm, z: z/norm } as QuaternionSample)
    } else result.push({ cts, x: a, y: b, z: c })
  }
  return result
}
