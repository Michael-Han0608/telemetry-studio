import { recognizeTrack } from './trackRecognition'

self.onmessage = ({ data }) => {
  self.postMessage(recognizeTrack(data.samples, data.tracks))
}
