import 'server-only'
import { gptGateway } from './transport'
import type { GptModel } from './contract'

/** Derived account metadata only. An unavailable catalog must never invent a model limit. */
export async function getGptModelCapabilities(model: string, signal?: AbortSignal): Promise<GptModel | null> {
  try {
    const response = await gptGateway('models?purpose=chat', undefined, signal)
    if (!response.ok) return null
    const data = await response.json() as { ok?: boolean; models?: GptModel[] }
    return data.ok && Array.isArray(data.models) ? data.models.find(item => item.slug === model) || null : null
  } catch (error) {
    signal?.throwIfAborted()
    return null
  }
}
