import { parentPort, workerData } from 'node:worker_threads'
import { verifiedBest } from '../../shared/telemetry/personalBest'

import { alignReferenceLaps } from '../../shared/telemetry/referenceLaps'

parentPort!.postMessage(workerData.source
  ? alignReferenceLaps(workerData.input, workerData.source, workerData.tracks)
  : verifiedBest(workerData.input, workerData.tracks))
