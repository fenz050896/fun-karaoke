import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HTMLAttributes, ReactNode } from 'react'
import Home from '@/app/page'

const api = vi.hoisted(() => ({
  searchYouTube: vi.fn(), checkTrackExists: vi.fn(), getLocalFiles: vi.fn(),
  getProcessingQueue: vi.fn(), getQueue: vi.fn(), addToQueue: vi.fn(), removeFromQueue: vi.fn(), startProcess: vi.fn(),
  success: vi.fn(), error: vi.fn(), info: vi.fn(),
}))
vi.mock('@/lib/api', () => api)
vi.mock('@/lib/toast-context', () => ({ useToast: () => api }))
vi.mock('@/components/shared/ThemeToggle', () => ({ default: () => null }))
vi.mock('@/components/home/QueuePanel', () => ({ default: () => null }))
vi.mock('@/components/home/LibraryPanel', () => ({ default: () => null }))
vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  motion: new Proxy({}, {
    get: (_target, tag: string) => {
      return (props: HTMLAttributes<HTMLElement> & { children?: ReactNode }) => {
        const { children, ...all } = props
        const dom = Object.fromEntries(Object.entries(all).filter(([key]) =>
          !['initial', 'animate', 'exit', 'transition', 'whileHover', 'whileTap', 'layout'].includes(key),
        ))
        if (tag === 'button') return <button {...dom}>{children}</button>
        return <div {...dom}>{children}</div>
      }
    },
  }),
}))

const first = { videoId: 'one', title: 'First song', artist: 'Artist', duration: 180 }
const second = { videoId: 'two', title: 'Second song', artist: 'Artist', duration: 200 }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

async function search(query = 'song') {
  await act(async () => {
    fireEvent.change(screen.getByPlaceholderText('What do you want to sing?'), { target: { value: query } })
    fireEvent.submit(screen.getByPlaceholderText('What do you want to sing?').closest('form')!)
    await flush()
  })
}

function item(title: string) {
  return screen.getByRole('heading', { name: title }).closest('.group') as HTMLElement
}

beforeEach(() => {
  api.getLocalFiles.mockResolvedValue({ files: [] })
  api.getProcessingQueue.mockResolvedValue({ processing: [], readyCount: 0 })
  api.getQueue.mockResolvedValue({ queue: [] })
  api.searchYouTube.mockResolvedValue({ results: [first, second] })
  api.checkTrackExists.mockReset()
  api.startProcess.mockReset().mockResolvedValue({ jobId: 'job' })
})
afterEach(cleanup)

it('shows results immediately while one status check waits and updates other items independently', async () => {
  const pending = deferred<{ exists: boolean; status: string }>()
  api.checkTrackExists.mockImplementation((id: string) => id === 'one'
    ? pending.promise : Promise.resolve({ exists: true, status: 'ready' }))
  render(<Home />)
  await search()
  expect(screen.getByRole('heading', { name: 'First song' })).toBeDefined()
  expect(screen.getByRole('button', { name: 'Search' }).hasAttribute('disabled')).toBe(false)
  expect(within(item('First song')).getByText('Checking status...')).toBeDefined()
  expect(within(item('First song')).queryByRole('button', { name: 'Process' })).toBeNull()
  expect(within(item('Second song')).getByRole('button', { name: 'Play' })).toBeDefined()
  await act(async () => { pending.resolve({ exists: false, status: 'not_found' }); await flush() })
  expect(within(item('First song')).getByRole('button', { name: 'Process' })).toBeDefined()
})

it('keeps failed status checks unknown instead of offering duplicate processing', async () => {
  api.checkTrackExists.mockRejectedValue(new Error('timed out'))
  render(<Home />)
  await search()
  expect(within(item('First song')).getByText('Status unavailable')).toBeDefined()
  expect(within(item('First song')).queryByRole('button')).toBeNull()
  expect(screen.getByRole('button', { name: 'Search' }).hasAttribute('disabled')).toBe(false)
})

it('does not offer Process for a track already being processed', async () => {
  api.checkTrackExists.mockResolvedValue({ exists: true, status: 'processing' })
  render(<Home />)
  await search()
  expect(within(item('First song')).getByText('Processing')).toBeDefined()
  expect(within(item('First song')).queryByRole('button')).toBeNull()
})

it('does not let an old status response overwrite a newer search for the same video', async () => {
  const old = deferred<{ exists: boolean; status: string }>()
  api.searchYouTube.mockResolvedValue({ results: [first] })
  api.checkTrackExists.mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ exists: true, status: 'ready' })
  render(<Home />)
  await search('old')
  await search('new')
  expect(within(item('First song')).getByRole('button', { name: 'Play' })).toBeDefined()
  await act(async () => { old.resolve({ exists: false, status: 'not_found' }); await flush() })
  expect(within(item('First song')).getByRole('button', { name: 'Play' })).toBeDefined()
  expect(within(item('First song')).queryByRole('button', { name: 'Process' })).toBeNull()
})

it('ignores an older search response after the newer search finished', async () => {
  const old = deferred<{ results: typeof first[] }>()
  api.searchYouTube.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ results: [second] })
  api.checkTrackExists.mockResolvedValue({ exists: false, status: 'not_found' })
  render(<Home />)
  await search('old')
  await search('new')
  await act(async () => { old.resolve({ results: [first] }); await flush() })
  expect(screen.getByRole('heading', { name: 'Second song' })).toBeDefined()
  expect(screen.queryByRole('heading', { name: 'First song' })).toBeNull()
})

it('preserves empty results and search errors without enrichment requests', async () => {
  api.searchYouTube.mockResolvedValueOnce({ results: [] }).mockRejectedValueOnce(new Error('YouTube unavailable'))
  render(<Home />)
  await search('empty')
  expect(screen.getByText('No results found')).toBeDefined()
  expect(api.checkTrackExists).not.toHaveBeenCalled()
  await search('failed')
  expect(screen.getByText('Search failed')).toBeDefined()
  expect(screen.getByText('YouTube unavailable')).toBeDefined()
  expect(api.checkTrackExists).not.toHaveBeenCalled()
})

it('does not update or report errors after a pending search is unmounted', async () => {
  const pending = deferred<{ results: typeof first[] }>()
  api.searchYouTube.mockReturnValueOnce(pending.promise)
  const view = render(<Home />)
  await search('waiting')
  view.unmount()
  await act(async () => { pending.reject(new Error('late failure')); await flush() })
  expect(api.error).not.toHaveBeenCalled()
  expect(api.checkTrackExists).not.toHaveBeenCalled()
})

it('adds a ready result to the queue without reprocessing', async () => {
  api.searchYouTube.mockResolvedValue({ results: [first] })
  api.checkTrackExists.mockResolvedValue({ exists: true, status: 'ready' })
  api.getQueue.mockResolvedValue({ queue: [{ videoId: 'already', title: 'Queued', artist: 'Artist' }] })
  api.addToQueue.mockResolvedValue({ success: true })
  render(<Home />)
  await search()
  await act(async () => { fireEvent.click(within(item('First song')).getByRole('button', { name: '+ Queue' })); await flush() })
  expect(api.addToQueue).toHaveBeenCalledWith('one', 'First song', 'Artist')
  expect(api.startProcess).not.toHaveBeenCalled()
})

it('starts processing only after the status is confirmed not found', async () => {
  api.searchYouTube.mockResolvedValue({ results: [first] })
  api.checkTrackExists.mockResolvedValue({ exists: false, status: 'not_found' })
  render(<Home />)
  await search()
  await act(async () => { fireEvent.click(within(item('First song')).getByRole('button', { name: 'Process' })); await flush() })
  expect(api.startProcess).toHaveBeenCalledWith('one', 'First song', 'Artist', 'karaoke', true, false)
  expect(within(item('First song')).getByText('Processing')).toBeDefined()
})

it('refreshes the library and processing results after jobs finish or fail', async () => {
  vi.useFakeTimers()
  try {
    api.checkTrackExists.mockResolvedValue({ exists: true, status: 'processing' })
    render(<Home />)
    await search()
    api.getProcessingQueue.mockResolvedValue({ processing: [{ videoId: 'two', status: 'error' }], readyCount: 1 })
    api.getLocalFiles.mockResolvedValue({ files: [first] })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(within(item('First song')).getByRole('button', { name: 'Play' })).toBeDefined()
    expect(within(item('Second song')).getByRole('button', { name: 'Process' })).toBeDefined()
    expect(api.searchYouTube).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('requests temporary backing vocals and shows the returned playback link', async () => {
  vi.useFakeTimers()
  try {
    api.searchYouTube.mockResolvedValue({ results: [first] })
    api.checkTrackExists.mockResolvedValue({ exists: false, status: 'not_found' })
    render(<Home />)
    await search()
    fireEvent.click(screen.getByLabelText('Save to library'))
    fireEvent.click(screen.getByLabelText('Keep backing vocals'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Process' })) })
    expect(api.startProcess).toHaveBeenCalledWith('one', 'First song', 'Artist', 'karaoke', false, true)
    api.getProcessingQueue.mockResolvedValue({
      processing: [], readyCount: 1, temporary: [{ ...first, videoId: 'temp-id' }],
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(screen.getByRole('link', { name: 'Play' }).getAttribute('href')).toBe('/karaoke/temp-id')
  } finally {
    vi.useRealTimers()
  }
})
