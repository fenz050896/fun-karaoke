'use client'

import { useEffect, useState, useEffectEvent, useRef } from 'react'
import {
  searchYouTube,
  checkTrackExists,
  getLocalFiles,
  deleteTrack,
  getProcessingQueue,
  addToQueue,
  startProcess,
  type TrackAvailability,
} from '@/lib/api'
import { useQueue } from '@/lib/use-queue'
import { useToast } from '@/lib/toast-context'
import SearchForm from '@/components/home/SearchForm'
import SearchResults from '@/components/home/SearchResults'
import QueuePanel from '@/components/home/QueuePanel'
import LibraryPanel from '@/components/home/LibraryPanel'
import TemporaryTracks from '@/components/shared/TemporaryTracks'
import ThemeToggle from '@/components/shared/ThemeToggle'
import PageContainer from '@/components/shared/PageContainer'

interface SearchResult {
  videoId: string
  title: string
  artist: string
  duration: number
}

interface DownloadedSong {
  videoId: string
  title: string
  artist: string
}

export default function Home() {
  const [query, setQuery] = useState('')
  const [searchType, setSearchType] = useState('all')
  const [results, setResults] = useState<SearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [hasSearched, setHasSearched] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [saveSongs, setSaveSongs] = useState(true)
  const [keepBacking, setKeepBacking] = useState(false)
  const [libraryVersion, setLibraryVersion] = useState(0)
  const [temporarySongs, setTemporarySongs] = useState<DownloadedSong[]>([])
  const [legacySongs, setLegacySongs] = useState<DownloadedSong[]>([])
  const [downloadedSongs, setDownloadedSongs] = useState<DownloadedSong[]>([])
  const { queue: playQueue, refreshQueue, queueError, removeSong, moveSong, moving } = useQueue()
  const [existingMap, setExistingMap] = useState<Record<string, TrackAvailability>>({})
  const searchTokenRef = useRef(0)

  const { success, error, info } = useToast()

  useEffect(() => () => { searchTokenRef.current += 1 }, [])

  const currentAvailability = useEffectEvent(() => existingMap)

  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    let readyCount: number | undefined
    let library: DownloadedSong[] | undefined

    async function poll() {
      const token = searchTokenRef.current
      const snapshot = currentAvailability()
      try {
        const data = await getProcessingQueue().catch(() => null)
        if (stopped) return
        const active = new Set<string>()
        for (const job of data?.processing || []) {
          if (job.status !== 'error') active.add(job.videoId)
        }
        const finished = Object.keys(snapshot).some(id =>
          snapshot[id].status === 'processing' && !active.has(id)
        )
        if (!library || (data && (readyCount !== data.readyCount || finished))) {
          const { files, unsaved } = await getLocalFiles()
          if (stopped) return
          library = [...files, ...(unsaved || [])]
          setDownloadedSongs(files)
          setLegacySongs(unsaved || [])
          if (data) setTemporarySongs(data.temporary || [])
          readyCount = data?.readyCount
        }
        if (!data || token !== searchTokenRef.current) return

        const ready = new Set(library.map(song => song.videoId))
        const changes: Record<string, TrackAvailability> = {}
        for (const [id, track] of Object.entries(snapshot)) {
          if (track.status !== 'processing' && track.status !== 'not_found') continue
          const status = ready.has(id) ? 'ready' : active.has(id) ? 'processing' : 'not_found'
          if (status !== track.status) changes[id] = { status, exists: status !== 'not_found' }
        }
        if (Object.keys(changes).length) {
          setExistingMap(prev => {
            const next = { ...prev }
            for (const [id, change] of Object.entries(changes)) {
              if (prev[id] === snapshot[id]) next[id] = change
            }
            return next
          })
        }
      } catch (err) {
        console.error('Failed to refresh library:', err)
      } finally {
        if (!stopped) timer = setTimeout(poll, 2000)
      }
    }

    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [libraryVersion])

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!query.trim()) return
    const token = ++searchTokenRef.current
    setLoading(true)
    setSearchError(null)
    setHasSearched(true)
    setExistingMap({})
    try {
      const data = await searchYouTube(query, 10, searchType)
      if (searchTokenRef.current !== token) return
      const items: SearchResult[] = data.results || []
      setResults(items)
      setExistingMap(Object.fromEntries(items.map(item => [
        item.videoId, { exists: null, status: 'checking' },
      ])))
      setLoading(false)

      items.forEach(item => {
        const update = (availability: TrackAvailability) => {
          if (searchTokenRef.current !== token) return
          setExistingMap(prev => ({ ...prev, [item.videoId]: availability }))
        }
        void checkTrackExists(item.videoId).then(update).catch(() => {
          update({ exists: null, status: 'unknown' })
        })
      })
    } catch (err) {
      if (searchTokenRef.current !== token) return
      const message = err instanceof Error ? err.message : 'Unknown error'
      setResults([])
      setExistingMap({})
      setSearchError(message)
      error('Search failed: ' + message)
    } finally {
      if (searchTokenRef.current === token) setLoading(false)
    }
  }

  const handleAddToQueue = async (item: SearchResult) => {
    if (playQueue.some((q) => q.videoId === item.videoId)) {
      info('Already in queue')
      return
    }
    const existing = existingMap[item.videoId]
    if (!existing?.exists || existing.status !== 'ready') {
      error('Song must be downloaded first')
      return
    }
    try {
      await addToQueue(item.videoId, item.title, item.artist)
      if (playQueue.length === 0) {
        window.location.href = `/karaoke/${item.videoId}?mode=karaoke`
        return
      }
      await refreshQueue()
      success('Added to queue')
    } catch (err) {
      void refreshQueue()
      error('Failed to add to queue: ' + (err instanceof Error ? err.message : 'Unknown error'))
    }
  }

  const handleLibraryAddToQueue = async (videoId: string, title: string, artist: string) => {
    if (playQueue.some((q) => q.videoId === videoId)) {
      info('Already in queue')
      return
    }
    try {
      await addToQueue(videoId, title, artist)
      await refreshQueue()
      success('Added to queue')
    } catch (err) {
      void refreshQueue()
      error('Failed to add to queue: ' + (err instanceof Error ? err.message : 'Unknown error'))
    }
  }

  const handleRemoveFromQueue = async (videoId: string) => {
    if (await removeSong(videoId)) success('Removed from queue')
  }

  const handleDelete = async (song: DownloadedSong) => {
    if (!window.confirm(`Delete “${song.title}” and all its audio files? This also removes it from the queue.`)) return
    try {
      await deleteTrack(song.videoId)
      setLibraryVersion(version => version + 1)
      setDownloadedSongs(prev => prev.filter(item => item.videoId !== song.videoId))
      setLegacySongs(prev => prev.filter(item => item.videoId !== song.videoId))
      setExistingMap(prev => ({ ...prev, [song.videoId]: { exists: false, status: 'not_found' } }))
      await refreshQueue()
      success('Song deleted')
      return true
    } catch (err) {
      error(err instanceof Error ? err.message : 'Failed to delete song')
    }
  }

  const handleProcess = async (item: SearchResult) => {
    const availability = existingMap[item.videoId]
    if (availability?.exists !== false || availability.status !== 'not_found') return
    const token = searchTokenRef.current
    setExistingMap(prev => ({ ...prev, [item.videoId]: { exists: true, status: 'submitting' } }))
    try {
      await startProcess(item.videoId, item.title, item.artist, 'karaoke', saveSongs, keepBacking)
      if (searchTokenRef.current === token) {
        setExistingMap(prev => ({ ...prev, [item.videoId]: { exists: true, status: 'processing' } }))
      }
      success(saveSongs
        ? 'Processing started. Visit the Processing page to track progress.'
        : 'Open Processing to play your temporary track when ready.')
    } catch (err) {
      if (searchTokenRef.current === token) {
        setExistingMap(prev => ({ ...prev, [item.videoId]: { exists: null, status: 'unknown' } }))
      }
      error('Failed to process: ' + (err instanceof Error ? err.message : 'Unknown error'))
    }
  }

  const navigateToKaraoke = (videoId: string) => {
    window.location.href = `/karaoke/${videoId}?mode=karaoke`
  }

  return (
    <PageContainer>
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-3xl sm:text-4xl font-black text-zinc-900 dark:text-zinc-100 tracking-tight">
            Fun{' '}
            <span className="bg-gradient-to-r from-fuchsia-500 to-fuchsia-400 bg-clip-text text-transparent">
              Karaoke
            </span>
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-0.5">
            Search, process, and sing your heart out
          </p>
        </div>
        <ThemeToggle />
      </div>

      {/* Search Form */}
      <SearchForm
        query={query}
        searchType={searchType}
        loading={loading}
        onQueryChange={setQuery}
        onSearchTypeChange={setSearchType}
        onSubmit={handleSearch}
      />

      {/* Two-column layout: Search Results left, Queue + Library right */}
      <div className="flex flex-col lg:flex-row gap-6">
        {/* Left: Search Results */}
        <div className="flex-1 lg:flex-[3] min-w-0">
          {results.length > 0 && !loading && (
            <fieldset className="flex flex-wrap gap-x-5 gap-y-2 text-sm accent-fuchsia-600">
              <legend className="sr-only">Processing options</legend>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={saveSongs} onChange={e => setSaveSongs(e.target.checked)} />
                Save to library
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={keepBacking} onChange={e => setKeepBacking(e.target.checked)} />
                Keep backing vocals
              </label>
              {!saveSongs && (
                <p className="w-full text-xs text-zinc-500 dark:text-zinc-400">
                  Play temporary tracks from Processing. They expire after an hour of inactivity or a server restart.
                </p>
              )}
            </fieldset>
          )}
          <SearchResults
            results={results}
            existingMap={existingMap}
            playQueue={playQueue}
            onProcess={handleProcess}
            onPlay={navigateToKaraoke}
            onAddToQueue={handleAddToQueue}
            loading={loading}
            hasSearched={hasSearched}
            errorMessage={searchError}
          />
        </div>

        {/* Right: Queue + Downloaded Songs stacked, sticky */}
        <div className="lg:flex-[2] lg:max-w-md xl:max-w-lg">
          <div className="lg:sticky lg:top-6 space-y-6">
            {queueError && <p role="alert" className="text-sm text-red-500">{queueError}</p>}
            <QueuePanel
              onMove={moveSong}
              moving={moving}
              queue={playQueue}
              nowPlayingVideoId={null}
              onPlay={navigateToKaraoke}
              onRemove={handleRemoveFromQueue}
              onPlayAll={
                playQueue.length > 0
                  ? () => navigateToKaraoke(playQueue[0].videoId)
                  : undefined
              }
            />

            <TemporaryTracks songs={temporarySongs} />
            <LibraryPanel
              onDelete={handleDelete}
              songs={downloadedSongs}
              playQueue={playQueue}
              onPlay={navigateToKaraoke}
              onAddToQueue={handleLibraryAddToQueue}
            />
            {legacySongs.length > 0 && (
              <LibraryPanel
                heading="Previously unsaved files"
                songs={legacySongs}
                playQueue={playQueue}
                onPlay={navigateToKaraoke}
                onDelete={handleDelete}
                onAddToQueue={handleLibraryAddToQueue}
              />
            )}
          </div>
        </div>
      </div>
    </PageContainer>
  )
}
