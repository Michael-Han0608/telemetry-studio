import { beforeEach, expect, it, vi } from 'vitest'
import type { FrameWorkerData } from './frameWorkerProtocol'

const state = vi.hoisted(() => ({ postMessage: vi.fn(), on: vi.fn(), createFrameRenderer: vi.fn(), renderFrame: vi.fn() }))
const data: FrameWorkerData = {
  width: 160, height: 90, widgets: [],
  telemetry: { deviceName: 'test', gpsStream: 'GPS5', videoDurationMs: 1000, samples: [], accel: [], gyro: [], gravity: [] },
  startFinish: { lat: 51, lon: -0.1 }, startFinishRadiusM: 6,
  sectorTiming: { s1: { lat: 51.001, lon: -0.1 }, s2: { lat: 51.002, lon: -0.1 } },
  reference: { eligible: [1, 2], timing: {
    lapNumber: 3, start: 2000, end: 3000, completed: true, validUntil: 3000, reason: null,
    excluded: false, longStopAt: null, times: [2000, 3000], distances: [0, 100], s1: 2300, s2: 2700
  } },
  corners: [{ name: 'T1', origin: { lat: 30, lon: 106 },
      entry: { lat: 30.001, lon: 106, anchor: { headingDeg: 22, progress: .1 } },
      exit: { lat: 30.002, lon: 106, anchor: { headingDeg: 76, progress: .2 } } }],
  excludedLaps: { '1000:61000': true },
  crossingAdjustmentsMs: { '2': 40 }, ignoredCrossings: { '1': true },
  trimStartMs: 200, trimEndMs: 1000, defaultFontFamily: 'Arial',
  assetDirectories: { fonts: 'fonts', icons: 'icons' }
}

vi.mock('node:worker_threads', () => ({
  parentPort: { postMessage: state.postMessage, on: state.on },
  get workerData() { return data }
}))
vi.mock('./frameRenderer', () => ({ createFrameRenderer: state.createFrameRenderer }))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  delete data.transparentHud
  state.createFrameRenderer.mockResolvedValue({ renderFrame: state.renderFrame })
})

async function startWorker(): Promise<void> {
  await import('./frameWorker')
  await vi.waitFor(() => expect(state.postMessage).toHaveBeenCalledWith({ kind: 'ready' }))
}

it.each([undefined, false, true] as const)('passes transparentHud=%s, project lap settings and the absolute trim range into the worker renderer', async transparentHud => {
  if (transparentHud !== undefined) data.transparentHud = transparentHud
  await startWorker()
  expect(state.createFrameRenderer).toHaveBeenCalledExactlyOnceWith(
    data.width, data.height, data.widgets, expect.any(Object), data.startFinish,
    data.startFinishRadiusM, data.crossingAdjustmentsMs, data.ignoredCrossings,
    data.trimEndMs, data.trimStartMs, data.defaultFontFamily, data.assetDirectories,
    data.sectorTiming, data.excludedLaps, transparentHud, data.corners, data.reference
  )
})

it('makes tiny pooled snapshots transferable without exposing unrelated pooled bytes', async () => {
  await startWorker()
  const pixels = Buffer.from([1, 2, 3, 4])
  state.renderFrame.mockReturnValue(pixels)
  const onRequest = state.on.mock.calls.find(([event]) => event === 'message')![1]
  onRequest({ kind: 'render', index: 0, sampleCts: 200, elapsedMs: 0 })
  const [response, transferList] = state.postMessage.mock.lastCall!
  expect(response.kind).toBe('frame')
  expect([...response.pixels]).toEqual([1, 2, 3, 4])
  expect(response.pixels.buffer.byteLength).toBe(4)
  expect(transferList).toEqual([response.pixels.buffer])
  expect(response.pixels.buffer).not.toBe(pixels.buffer)
})
