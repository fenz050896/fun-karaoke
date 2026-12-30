import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { addToQueue, checkTrackExists, moveQueueItem, removeFromQueue } from '@/lib/api'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('bounds status checks to five seconds and aborts a pending request', async () => {
  let signal!: AbortSignal
  vi.stubGlobal('fetch', vi.fn((_url, options) => {
    signal = options?.signal
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    })
  }))
  const pending = checkTrackExists('song')
  const rejected = expect(pending).rejects.toMatchObject({ code: 'request_timeout' })
  await vi.advanceTimersByTimeAsync(5000)
  expect(signal?.aborted).toBe(true)
  await rejected
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps the timeout active until the JSON body is read', async () => {
  let signal!: AbortSignal
  vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
    signal = options?.signal
    return {
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      }),
    }
  }))
  const pending = checkTrackExists('song')
  const rejected = expect(pending).rejects.toMatchObject({ code: 'request_timeout' })
  await vi.advanceTimersByTimeAsync(5000)
  await rejected
  expect(signal.aborted).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('clears the timer on success and HTTP errors', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({
    ok: true, json: async () => ({ exists: true, status: 'ready' }),
  }).mockResolvedValueOnce({ ok: false }))
  await expect(checkTrackExists('one')).resolves.toEqual({ exists: true, status: 'ready' })
  expect(vi.getTimerCount()).toBe(0)
  await expect(checkTrackExists('two')).rejects.toThrow('Check failed')
  expect(vi.getTimerCount()).toBe(0)
})

it('rejects queue errors even when HTTP status is 200', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: false, error: 'Queue changed' })))
  await expect(addToQueue('one')).rejects.toThrow('Queue changed')
  await expect(removeFromQueue('one')).rejects.toThrow('Queue changed')
  await expect(moveQueueItem('one', 'three')).rejects.toThrow('Queue changed')
})
