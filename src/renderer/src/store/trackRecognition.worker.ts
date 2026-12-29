import { recognizeTrack } from '@shared/telemetry/trackRecognition'

self.onmessage = ({ data }) => {
  self.postMessage(recognizeTrack(data.samples, data.tracks))
}
