import { describe, expect, it } from 'vitest'
import { parseVbo } from './vbo'

function read(columns: string, rows: string[]) {
  return parseVbo(['\uFEFF[header]', 'time', '[Column Names]', columns, '[data]', ...rows].join('\r\n'), 'session.VBO')
}

describe('VBOX recordings', () => {
  it('decodes UTC, minutes west, satellite flags, velocity and optional channels by name', () => {
    const log = read('sats time lat long velocity heading height vert-vel event', [
      '137 162235.40 +03119.09973 +00058.49277 036.000 321.85 +00152.58 +003.600 00000',
      '073 162235.90 +03119.10120 +00058.49377 036.100 065.93 +00152.58 +000.000 00000'
    ])
    expect(log.startUtcMs).toBe(58_955_400)
    expect(log.samples[0]).toEqual({
      cts: 0, lat: 3119.09973 / 60, lon: -58.49277 / 60, speed2D: 10, speed3D: Math.hypot(10, 1),
      altitude: 152.58, headingDeg: 321.85, satellites: 9
    })
    expect(log.samples[1]).toMatchObject({ cts: 500, satellites: 9 })
  })

  it('accepts explicit degree and m/s labels, tab delimiters and G channels', () => {
    const log = read('time\tlon_deg\tlat_deg\tspeed_m/s\tLatAcc\tLongAcc', [
      '9:01:00.000\t116.3\t40.1\t10\t+0.30\t-0.25', '90100.040 116.3 40.100004 10 0 0'
    ])
    expect(log.samples[0]).toMatchObject({ lon: 116.3, lat: 40.1, speed2D: 10, lateralG: 0.3, longitudinalG: -0.25 })
    expect(log.samples[1].cts).toBe(40)
  })

  it('preserves elapsed time before GPS lock and across midnight, skips bad rows and spikes', () => {
    const log = read('time sats lat long velocity', [
      '235959.92 128 2400 -6960 36', '235959.96 12 2400 -6960 36', '000000.00 12 2400.0002 -6960 36',
      '000000.00 12 2400.0002 -6960 36', '000000.04 12 3100 -6960 36', '000000.08 12 2400.0006 -6960 36',
      '000000.12 12 2400 -6960 -12', '000000.16 10 NaN -6960 12', '126100 11 2400 -6960 25'
    ])
    expect(log.rows).toBe(9)
    expect(log.samples.map(p => p.cts)).toEqual([40, 80, 160])
    expect(log.samples[0].lon).toBe(116)
  })

  it.each(['130000 0 0 0 36', '130000 12 2400 -6960 36', '235959 12 NaN 0 36'])(
    'does not let an isolated clock jump discard later fixes (%s)', row => {
      const fixes = Array.from({ length: 10 }, (_, i) => (120000 + i) + ' 12 2400 -6960 36')
      fixes.splice(4, 0, row)
      const parsed = read('time sats lat long velocity', fixes)
      expect(parsed.rows).toBe(11)
      expect(parsed.samples.map(p => p.cts)).toEqual(Array.from({ length: 10 }, (_, i) => 1000 * i))
    }
  )

  it('rejects even a sub-second clock spike before it can displace high-rate fixes', () => {
    const times = Array.from({ length: 25 }, (_, i) => i * 40)
    const fixes = times.map(ms => (120000 + ms / 1000).toFixed(2) + ' 12 2400 -6960 36')
    fixes.splice(4, 0, '120000.95 12 2400 -6960 36')
    const log = read('time sats lat long velocity', fixes)
    expect(log.samples.map(p => p.cts)).toEqual(times)
  })

  it.each([2, 5, 10])('rolls back a burst of %i plausible but wrong UTC fixes', length => {
    const times = Array.from({ length: 25 }, (_, i) => i * 40)
    const fixes = times.map(ms => (120000 + ms / 1000).toFixed(2) + ' 12 2400 -6960 36')
    fixes.splice(4, 0, ...times.slice(0, length).map(ms => (130000 + ms / 1000).toFixed(2) + ' 12 2400 -6960 36'))
    const log = read('time sats lat long velocity', fixes)
    expect(log.samples.map(p => p.cts)).toEqual(times)
    expect(log.rows).toBe(times.length + length)
  })

  it('keeps a pre-lock wait across midnight and ignores a false rollover and delayed packet', () => {
    const log = read('time sats lat long velocity', [
      '235959.88 0 0 0 0', '000000.00 10 2400 -6960 36', '000000.04 10 2400 -6960 36',
      '235959.96 10 2400 -6960 36', '235959.99 0 0 0 0', '000000.08 10 2400 -6960 36'
    ])
    expect(log.startUtcMs).toBe(86399880)
    expect(log.samples.map(p => p.cts)).toEqual([120, 160, 200])
  })

  it('keeps a real midnight crossing after an early start and a long GPS outage', () => {
    const fixes = ['053000', '053001', '235958', '235959', '000000', '000001']
    const log = read('time lat long velocity', fixes.map(t => t + ' 2400 -6960 36'))
    expect(log.samples.map(p => p.cts)).toEqual([0, 1000, 66598000, 66599000, 66600000, 66601000])
  })

  it('keeps fixes around midnight after a burst of premature rollovers', () => {
    const fixes = ['235959.84', '235959.88', '000100', '000101', '235959.92', '235959.96', '000000', '000000.04']
    const log = read('time lat long velocity', fixes.map(t => t + ' 2400 -6960 36'))
    expect(log.samples.map(p => p.cts)).toEqual([0, 40, 80, 120, 160, 200])
  })

  it('retains a genuine gap and does not count a broken row as midnight', () => {
    const log = read('time sats lat long velocity', [
      '235950 10 2400 -6960 36', '000001 0 0 0 0', '235951 10 2400 -6960 36',
      '000100 10 2400 -6960 36', '000101 10 2400 -6960 36'
    ])
    expect(log.samples.map(p => p.cts)).toEqual([0, 1000, 70000, 71000])
  })

  it('rejects unrecognised headers, mixed units and a log with no usable fixes', () => {
    expect(() => read('time lat long', [])).toThrow(/velocity/)
    expect(() => read('time lat_deg long velocity', [])).toThrow(/units/)
    expect(() => read('time lat long speed', ['120000 0 0 1', '120001 6600 1000 1'])).toThrow(/No usable/)
  })
})
