import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioProvider, useAudio } from '@/lib/audio-context'
import MiniPlayer from '@/components/MiniPlayer'

const api = vi.hoisted(() => ({
  getTrack: vi.fn(),
  getQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  push: vi.fn(),
}))
vi.mock('@/lib/api', () => ({
  ...api,
  getInstrumentalUrl: (id: string) => `/audio/${id}/instrumental`,
  getVocalsUrl: (id: string) => `/audio/${id}/vocals`,
}))
vi.mock('next/navigation', () => ({
  useRouter: () => api,
  usePathname: () => '/',
}))

class FakeAudio extends EventTarget {
  static instances: FakeAudio[] = []
  src = ''
  readyState = 0
  error: MediaError | null = null
  duration = 180
  currentTime = 0
  paused = true
  seeking = false
  play = vi.fn((): Promise<void> => {
    this.paused = false
    return Promise.resolve()
  })
  pause = vi.fn(() => { this.paused = true })
  load = vi.fn(() => {
    if (!this.src) {
      this.readyState = 0
      this.error = null
      this.currentTime = 0
    }
  })
  setAttribute = vi.fn()
  removeAttribute = vi.fn((name: string) => { if (name === 'src') this.src = '' })

  constructor() {
    super()
    FakeAudio.instances.push(this)
  }

  ready() {
    this.readyState = HTMLMediaElement.HAVE_ENOUGH_DATA
    this.dispatchEvent(new Event('loadedmetadata'))
    this.dispatchEvent(new Event('canplay'))
  }

  fail() {
    this.error = { code: 4 } as MediaError
    this.dispatchEvent(new Event('error'))
  }
}

class FakeAudioContext {
  state = 'running'
  currentTime = 0
  destination = {}
  resume = vi.fn(async () => { this.state = 'running' })
  close = vi.fn(async () => { this.state = 'closed' })
  createMediaElementSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
  createGain = vi.fn(() => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    gain: {
      value: 0,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    },
  }))
}

let audio: ReturnType<typeof useAudio>

function Probe() {
  const value = useAudio()
  useEffect(() => { audio = value }, [value])
  return <output data-testid="state">{value.isPlaying ? 'playing' : 'paused'}:{value.audioError}</output>
}

function mountPlayer() {
  render(<AudioProvider><Probe /><MiniPlayer /></AudioProvider>)
  return FakeAudio.instances as [FakeAudio, FakeAudio]
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

async function beginTrack(mode: 'karaoke' | 'full' = 'karaoke', id = 'one') {
  await act(async () => {
    audio.playTrack(id, mode)
    await flush()
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeAudio.instances = []
  vi.stubGlobal('Audio', FakeAudio)
  vi.stubGlobal('AudioContext', FakeAudioContext)
  api.getTrack.mockImplementation(async (videoId: string) => ({
    videoId, title: `Song ${videoId}`, artist: 'Artist', status: 'ready', lyrics: [],
  }))
  api.getQueue.mockResolvedValue({ queue: [] })
  api.removeFromQueue.mockResolvedValue({ success: true })
})

afterEach(() => {
  cleanup()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Karaoke playback', () => {
  it('advances after a directly played song that was never queued', async () => {
    const [instrumental] = mountPlayer()
    api.removeFromQueue.mockRejectedValueOnce({ code: 'not_queued' })
    api.getQueue.mockResolvedValueOnce({ queue: [{ videoId: 'two' }] })
    await beginTrack()
    await act(async () => { instrumental.ready(); await flush() })
    await act(async () => { instrumental.dispatchEvent(new Event('ended')); await flush() })
    expect(api.push).toHaveBeenCalledWith('/karaoke/two?mode=karaoke')
  })

  it('starts instrumental without waiting for vocal metadata', async () => {
    const [instrumental, vocals] = mountPlayer()
    await beginTrack()
    await act(async () => { instrumental.ready(); await flush() })
    expect(audio.isPlaying).toBe(true)
    expect(audio.audioLoading).toBe(false)
    expect(vocals.readyState).toBe(0)
  })

  it('keeps karaoke usable when vocals fail, including pause, seek and resume', async () => {
    const [instrumental, vocals] = mountPlayer()
    await beginTrack()
    await act(async () => { vocals.fail(); instrumental.ready(); await flush() })
    expect(audio.isPlaying).toBe(true)
    expect(audio.audioError).toBeNull()
    act(() => audio.togglePlay())
    await act(async () => { audio.seek(45); await flush() })
    expect(audio.currentTime).toBe(45)
    expect(vocals.currentTime).toBe(0)
    await act(async () => { audio.togglePlay(); await flush() })
    expect(audio.isPlaying).toBe(true)
    expect(audio.audioError).toBeNull()
  })

  it('does not wait for a pending vocal play promise in karaoke', async () => {
    const [instrumental, vocals] = mountPlayer()
    vocals.play.mockImplementation(() => new Promise<void>(() => {}))
    await beginTrack()
    await act(async () => { instrumental.ready(); vocals.ready(); await flush() })
    expect(audio.isPlaying).toBe(true)
    expect(audio.audioLoading).toBe(false)
  })

  it('reports failed vocals in Full mode rather than starting incomplete playback', async () => {
    const [instrumental, vocals] = mountPlayer()
    await beginTrack('full')
    await act(async () => { instrumental.ready(); vocals.fail(); await flush() })
    expect(audio.isPlaying).toBe(false)
    expect(audio.audioError).toBeTruthy()
    expect(audio.audioLoading).toBe(false)
  })

  it('can leave a pending Full-mode vocal load and start karaoke immediately', async () => {
    const [instrumental] = mountPlayer()
    await beginTrack('full')
    await act(async () => { instrumental.ready(); await flush() })
    expect(audio.isPlaying).toBe(false)
    await act(async () => { audio.setMode('karaoke'); await flush() })
    expect(audio.playbackMode).toBe('karaoke')
    expect(audio.isPlaying).toBe(true)
    expect(audio.audioLoading).toBe(false)
    expect(audio.audioError).toBeNull()
  })

  it('can resume after pausing before instrumental metadata arrives', async () => {
    const [instrumental] = mountPlayer()
    await beginTrack()
    act(() => audio.togglePlay())
    await act(async () => { instrumental.ready(); await flush() })
    expect(audio.isPlaying).toBe(false)
    expect(audio.duration).toBe(180)
    await act(async () => { audio.togglePlay(); await flush() })
    expect(audio.isPlaying).toBe(true)
  })

  it('does not replay when pending Full-mode metadata arrives after pause', async () => {
    const [instrumental, vocals] = mountPlayer()
    await beginTrack('full')
    await act(async () => { instrumental.ready(); await flush() })
    expect(audio.wantsPlayback).toBe(true)
    act(() => audio.togglePlay())
    await act(async () => { vocals.ready(); await flush() })
    expect(audio.isPlaying).toBe(false)
    expect(audio.wantsPlayback).toBe(false)
    expect(instrumental.play).not.toHaveBeenCalled()
  })

  it('aligns available vocals when changing from karaoke to Full', async () => {
    const [instrumental, vocals] = mountPlayer()
    await beginTrack()
    await act(async () => { instrumental.ready(); await flush() })
    instrumental.currentTime = 12
    await act(async () => { vocals.ready(); audio.setMode('full'); await flush() })
    expect(audio.playbackMode).toBe('full')
    expect(vocals.currentTime).toBe(12)
    expect(vocals.play).toHaveBeenCalled()
    expect(audio.audioError).toBeNull()
  })

  it('ignores an older track load when a newer track has already started', async () => {
    let resolveOld!: (track: unknown) => void
    api.getTrack.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    const [instrumental] = mountPlayer()
    await beginTrack('karaoke', 'old')
    await beginTrack('karaoke', 'new')
    await act(async () => {
      instrumental.ready()
      await flush()
      resolveOld({ videoId: 'old', title: 'Old', lyrics: [] })
      await flush()
    })
    expect(audio.videoId).toBe('new')
    expect(audio.track?.title).toBe('Song new')
    expect(audio.isPlaying).toBe(true)
  })

  it('leaves rejected autoplay paused and allows a later manual play', async () => {
    const [instrumental, vocals] = mountPlayer()
    instrumental.play.mockRejectedValueOnce(new DOMException('Blocked', 'NotAllowedError'))
    await beginTrack()
    await act(async () => { instrumental.ready(); vocals.ready(); await flush() })
    expect(audio.isPlaying).toBe(false)
    expect(audio.audioError).toBeNull()
    await act(async () => { audio.togglePlay(); await flush() })
    expect(audio.isPlaying).toBe(true)
  })
})

describe('buffering controls', () => {
  it('labels pause intent correctly and does not resume after buffering is cancelled', async () => {
    const [instrumental, vocals] = mountPlayer()
    await beginTrack()
    await act(async () => { instrumental.ready(); vocals.ready(); await flush() })
    act(() => instrumental.dispatchEvent(new Event('waiting')))
    expect(audio.isPlaying).toBe(false)
    expect(audio.audioLoading).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel buffering' }))
    const calls = instrumental.play.mock.calls.length
    await act(async () => { instrumental.dispatchEvent(new Event('canplay')); await flush() })
    expect(instrumental.play).toHaveBeenCalledTimes(calls)
    expect(audio.isPlaying).toBe(false)
    expect(audio.audioLoading).toBe(false)
    expect(screen.getByRole('button', { name: 'Play' })).toBeDefined()
  })

  it('resumes automatically after buffering when playback was not cancelled', async () => {
    const [instrumental, vocals] = mountPlayer()
    await beginTrack()
    await act(async () => { instrumental.ready(); vocals.ready(); await flush() })
    act(() => instrumental.dispatchEvent(new Event('waiting')))
    await act(async () => { instrumental.dispatchEvent(new Event('canplay')); await flush() })
    expect(audio.isPlaying).toBe(true)
    expect(audio.audioLoading).toBe(false)
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDefined()
  })
})
