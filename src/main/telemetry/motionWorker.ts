import { parentPort, workerData } from 'node:worker_threads'
import type { MotionMode, TelemetryData } from '../../shared/types'
import { estimateMotion } from './motion'

const { telemetry, mode } = workerData as { telemetry: TelemetryData; mode: MotionMode }
parentPort!.postMessage(estimateMotion(telemetry, mode))
