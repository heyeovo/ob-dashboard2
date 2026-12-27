import { afterEach, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/cc-voice/route'
import { GET } from '@/app/api/cc-attachments/[id]/route'
import { newTurnRequestId } from '@/app/cc/engineRouting'
import { fetchAttachmentResponse, uploadAttachment } from '@/app/lib/havenAttachments'
import { encodeVoice, VOICE_MODEL, WAV_LIMIT } from '@/app/lib/voice'
import { checkGptInputSize, voiceContent } from '@/app/lib/gptSubscription/transport'

vi.mock('@/app/lib/havenAttachments', () => ({ uploadAttachment: vi.fn(), fetchAttachmentResponse: vi.fn() }))
vi.mock('@/app/lib/havenConfig', () => ({ getHavenGatewayConnection: () => ({ baseUrl: 'https://example.org', token: 'test' }),
  joinHavenUrl: (base: string, path: string) => base + path }))

const id = '1234567890abcdef1234567890abcdef'
const wav = encodeVoice(new Float32Array([0, 1, -1]))
function recording(query = '', type = 'audio/wav') {
  return new Request(`https://example.org/api/cc-voice${query}`, {
    method: 'POST', body: wav, headers: { 'X-CC-Voice': '1', 'Content-Type': type, 'Content-Length': String(wav.byteLength) },
  })
}

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks() })

it('only transcribes dictation without creating a Haven attachment', async () => {
  const service = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('https://example.org/gateway/api/gpt-subscription/responses')
    const body = JSON.parse(String(init.body))
    expect(body.model).toBe(VOICE_MODEL)
    expect(body.input).toEqual([{ role: 'user', content: voiceContent('转写这段录音。', wav) }])
    const frame = (event: string, text = '') => `event: ${event}\ndata: ${JSON.stringify({ request_id: body.request_id, text })}\n\n`
    return new Response(frame('delta', '你') + frame('delta', '好') + frame('completed'), { headers: { 'Content-Type': 'text/event-stream' } })
  })
  vi.stubGlobal('fetch', service)
  expect(await (await POST(recording())).json()).toEqual({ text: '你好' })
  expect(service).toHaveBeenCalledTimes(1)
  expect(uploadAttachment).not.toHaveBeenCalled()
})

it('rejects invalid media and does not echo upstream errors', async () => {
  const service = vi.fn().mockResolvedValue(new Response('private detail', { status: 401 }))
  vi.stubGlobal('fetch', service)
  expect((await POST(recording('', 'text/html'))).status).toBe(400)
  expect(service).not.toHaveBeenCalled()
  const failed = await POST(recording())
  expect(failed.status).toBe(502)
  expect(await failed.text()).not.toContain('private detail')
})

it('stores a voice clip separately, preserving its playback key', async () => {
  const service = vi.fn()
  vi.stubGlobal('fetch', service)
  vi.mocked(uploadAttachment).mockResolvedValue({ ok: true, status: 200, error: '', attachment: {
    id, kind: 'voice', session_id: 'demo', turn_id: null, round_id: null, filename: 'voice.wav',
    mime_type: 'audio/wav', byte_size: wav.byteLength, sha256: '', created_at: '', cleared: false,
  } })
  const result = await POST(recording('?session_id=demo'))
  expect(service).not.toHaveBeenCalled()
  expect(uploadAttachment).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'demo', kind: 'voice' }))
  expect(newTurnRequestId((await result.json()).id)).toBe(`voice-${id}`)
  expect(newTurnRequestId()).not.toMatch(/^voice-/)
})

it('encodes PCM16 and accounts for two minutes of audio separately from the text budget', () => {
  expect(Buffer.from(wav).subarray(0, 4).toString()).toBe('RIFF')
  expect(new DataView(wav).getUint32(24, true)).toBe(16000)
  expect(new DataView(wav).getInt16(46, true)).toBe(32767)
  expect(new DataView(wav).getInt16(48, true)).toBe(-32768)
  const full = encodeVoice(new Float32Array(120 * 16000))
  expect(full.byteLength).toBe(WAV_LIMIT)
  expect(() => checkGptInputSize({ request_id: id, model: VOICE_MODEL, instructions: '',
    input: [{ role: 'user', content: voiceContent('听录音', full) }] })).not.toThrow()
})

it('serves mobile playback byte ranges scoped to the current session', async () => {
  vi.mocked(fetchAttachmentResponse).mockResolvedValue(new Response('demo', { headers: {
    'X-Ombre-Attachment-Kind': 'voice', 'Content-Type': 'audio/mp4',
  } }))
  const request = new NextRequest(`https://example.org/api/cc-attachments/${id}?session_id=demo`, { headers: { Range: 'bytes=0-1' } })
  const response = await GET(request, { params: Promise.resolve({ id }) })
  expect(fetchAttachmentResponse).toHaveBeenCalledWith(id, 'demo')
  expect(response.status).toBe(206)
  expect(response.headers.get('content-range')).toBe('bytes 0-1/4')
  expect(await response.text()).toBe('de')
})
