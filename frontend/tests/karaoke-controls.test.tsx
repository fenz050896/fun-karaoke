import { Suspense } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import KaraokePage from '@/app/karaoke/[videoId]/page'

const player = vi.hoisted(() => ({
  videoId: 'one',
  track: { videoId: 'one', title: 'Song', artist: 'Artist', lyrics: [] },
  playbackMode: 'karaoke',
  isPlaying: false,
  wantsPlayback: true,
  currentTime: 0,
  duration: 180,
  loading: false,
  audioLoading: true,
  error: null,
  audioError: null,
  playTrack: vi.fn(), reloadTrackMetadata: vi.fn(), setMode: vi.fn(),
  togglePlay: vi.fn(), seek: vi.fn(),
}))
vi.mock('@/lib/audio-context', () => ({ useAudio: () => player }))
vi.mock('@/lib/api', () => ({ getQueue: async () => ({ queue: [] }), refreshLyrics: vi.fn(), removeFromQueue: vi.fn() }))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }))

beforeEach(() => {
  player.isPlaying = false
  player.wantsPlayback = true
  player.audioLoading = true
})
afterEach(cleanup)

async function mountPage() {
  const params = Promise.resolve({ videoId: 'one' })
  await act(async () => {
    render(<Suspense fallback="Loading"><KaraokePage params={params} /></Suspense>)
  })
}

it('shows cancel buffering and an accurate Now Playing status during buffering', async () => {
  await mountPage()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel buffering' }))
  expect(player.togglePlay).toHaveBeenCalledOnce()
  expect(screen.getByText('Buffering')).toBeDefined()
  expect(screen.queryByText('Paused')).toBeNull()
})

it('shows Play only when playback has actually been paused', async () => {
  player.wantsPlayback = false
  player.audioLoading = false
  await mountPage()
  expect(screen.getByRole('button', { name: 'Play' })).toBeDefined()
  expect(screen.getByText('Paused')).toBeDefined()
})
