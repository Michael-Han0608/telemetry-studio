import { WASI } from 'node:wasi'
import { vqfModule } from './vqfModule'

interface Filter {
  memory: WebAssembly.Memory
  reserve: (n: number) => number
  estimate: (n: number, dt: number, tau: number, ptr: number) => number
  release: (ptr: number) => void
}

let filter: Filter | undefined

/** Published offlineVQF 6D algorithm. Input channels use rad/s and m/s². */
export function offlineOrientation(gyro: Float64Array, accel: Float64Array, hz: number): Float64Array {
  if (!filter) {
    const wasi = new WASI({ version: 'preview1' })
    const instance = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(vqfModule, 'base64')), wasi.getImportObject() as WebAssembly.Imports)
    wasi.initialize(instance)
    filter = instance.exports as unknown as Filter
  }
  const n = gyro.length / 3
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000 || accel.length !== gyro.length || !(hz > 0 && hz <= 250)) {
    throw Error('Invalid VQF input')
  }
  const ptr = filter.reserve(n)
  if (!ptr) throw Error('Unable to allocate motion filter memory')
  try {
    const input = new Float64Array(filter.memory.buffer, ptr, n * 6)
    input.set(gyro)
    input.set(accel, n * 3)
    const out = filter.estimate(n, 1 / hz, 3, ptr)
    // The filter can grow WASM memory, which detaches the original TypedArray.
    return new Float64Array(filter.memory.buffer, out, n * 4).slice()
  } finally { filter.release(ptr) }
}
