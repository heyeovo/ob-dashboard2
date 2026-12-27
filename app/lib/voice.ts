export const VOICE_MODEL = 'gpt-6.3-astra'
export const RAW_VOICE = '【原声消息】'
export const WAV_LIMIT = 44 + 120 * 32000

export function encodeVoice(samples: Float32Array) {
  if (!samples.length || samples.length > 120 * 16000) throw new Error('录音为空或超过两分钟')
  const data = new ArrayBuffer(44 + samples.length * 2)
  const header = new DataView(data)
  const label = (offset: number, text: string) => new Uint8Array(data, offset, text.length).set(new TextEncoder().encode(text))
  label(0, 'RIFF'); header.setUint32(4, data.byteLength - 8, true)
  label(8, 'WAVEfmt '); header.setUint32(16, 16, true)
  header.setUint16(20, 1, true); header.setUint16(22, 1, true)
  header.setUint32(24, 16000, true); header.setUint32(28, 32000, true)
  header.setUint16(32, 2, true); header.setUint16(34, 16, true)
  label(36, 'data'); header.setUint32(40, data.byteLength - 44, true)
  samples.forEach((sample, index) => header.setInt16(44 + index * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true))
  return data
}

export async function voiceWav(blob: Blob) {
  const decoder = new OfflineAudioContext(1, 1, 16000)
  const audio = await decoder.decodeAudioData(await blob.arrayBuffer())
  const samples = new Float32Array(Math.min(audio.length, 120 * 16000))
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    const input = audio.getChannelData(channel)
    for (let index = 0; index < samples.length; index++) samples[index] += input[index] / audio.numberOfChannels
  }
  return new Blob([encodeVoice(samples)], { type: 'audio/wav' })
}
