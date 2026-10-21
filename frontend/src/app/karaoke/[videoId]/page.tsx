'use client'

import { use, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { getQueue, refreshLyrics, removeFromQueue } from '@/lib/api'
import { useAudio } from '@/lib/audio-context'

type QueueItem = {
  videoId: string
  title: string
  artist: string
}

export default function KaraokePage({
  params,
}: {
  params: Promise<{ videoId: string }>
}) {
  const { videoId } = use(params)
  const searchParams = useSearchParams()
  const initialMode = searchParams.get('mode') === 'full' ? 'full' : 'karaoke'

  const {
    videoId: currentVideoId,
    track,
    playbackMode,
    isPlaying,
    wantsPlayback,
    currentTime,
    duration,
    loading,
    audioLoading,
    error,
    audioError,
    playTrack,
    reloadTrackMetadata,
    setMode,
    togglePlay,
    seek,
  } = useAudio()

  const activeRef = useRef<HTMLDivElement | null>(null)
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [seekValue, setSeekValue] = useState(0)
  const [refreshingLyrics, setRefreshingLyrics] = useState(false)
  const [lyricsRefreshMessage, setLyricsRefreshMessage] = useState<string | null>(null)
  const [lyricsRefreshError, setLyricsRefreshError] = useState<string | null>(null)
  const seekingRef = useRef(false)

  // Play track on mount if different from currently playing
  useEffect(() => {
    if (currentVideoId !== videoId) {
      playTrack(videoId, initialMode)
    }
  }, [videoId]) // eslint-disable-line react-hooks/exhaustive-deps

  // Load queue
  useEffect(() => {
    const loadQueue = async () => {
      try {
        const data = await getQueue()
        setQueue(data.queue || [])
      } catch (err) {
        console.error('Failed to load queue:', err)
      }
    }
    loadQueue()
  }, [])

  // Sync seek bar when not dragging
  useEffect(() => {
    if (!seekingRef.current) {
      setSeekValue(currentTime)
    }
  }, [currentTime])

  const activeIndex = useMemo(() => {
    const lyrics = track?.lyrics ?? []
    if (!lyrics.length) return -1

    for (let i = lyrics.length - 1; i >= 0; i -= 1) {
      if (currentTime >= lyrics[i].start) {
        return i
      }
    }

    return -1
  }, [currentTime, track?.lyrics])

  const nextQueueItem = useMemo(() => {
    return queue.find((item) => item.videoId !== videoId) || null
  }, [queue, videoId])

  const canRefreshLyrics = track?.lyricsSource === 'whisper'
    || track?.lyricsSource === 'none'

  const upcomingQueue = useMemo(() => {
    return queue.filter((item) => item.videoId !== videoId)
  }, [queue, videoId])

  const progress = duration > 0 ? Math.min((currentTime / duration) * 100, 100) : 0

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [activeIndex])

  const handleRemoveFromQueue = async (videoIdToRemove: string) => {
    try {
      await removeFromQueue(videoIdToRemove)
      setQueue(prev => prev.filter(q => q.videoId !== videoIdToRemove))
    } catch (err) {
      console.error('Failed to remove from queue:', err)
    }
  }

  const handlePlayFromQueue = (vid: string) => {
    window.location.href = `/karaoke/${vid}?mode=karaoke`
  }

  const handleRetry = () => {
    playTrack(videoId, playbackMode)
  }

  const handleRefreshLyrics = async () => {
    setRefreshingLyrics(true)
    setLyricsRefreshMessage(null)
    setLyricsRefreshError(null)

    try {
      await refreshLyrics(videoId)
      await reloadTrackMetadata(videoId)
      setLyricsRefreshMessage('Synced lyrics loaded from LRCLIB.')
    } catch (err) {
      setLyricsRefreshError(
        err instanceof Error ? err.message : 'Lyrics could not be refreshed.'
      )
    } finally {
      setRefreshingLyrics(false)
    }
  }

  const handleSeekStart = () => {
    seekingRef.current = true
  }

  const handleSeekChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = Number(e.target.value)
    setSeekValue(time)
    if (!seekingRef.current) seek(time)
  }

  const handleSeekEnd = (e: React.SyntheticEvent<HTMLInputElement>) => {
    if (!seekingRef.current) return
    seekingRef.current = false
    seek(Number(e.currentTarget.value))
  }

  const handleSeekKeyDown = () => {
    seekingRef.current = true
  }

  return (
    <div className="h-screen bg-black text-zinc-100 flex flex-col overflow-hidden">
      {/* Header */}
      <div className="shrink-0 px-6 pt-4 pb-2">
        <Link href="/" className="text-sm text-zinc-400 hover:text-zinc-200">
          ← Back to Home
        </Link>
        <h1 className="mt-1 text-xl font-bold leading-tight line-clamp-1">
          {track?.title || 'Loading...'}
        </h1>
        <p className="text-sm text-zinc-400">
          {loading ? 'Loading track...' : error ? 'Track unavailable' : track?.artist || 'Unknown artist'}
        </p>
      </div>

      {/* Audio Controls + Mode Switch */}
      <div className="shrink-0 px-6 py-2">
        <div className="flex items-center gap-3">
          <button
            onClick={togglePlay}
            className="p-2 rounded-full bg-zinc-100 text-zinc-950 hover:bg-zinc-200 transition shrink-0"
            aria-label={wantsPlayback ? (audioLoading ? 'Cancel buffering' : 'Pause') : 'Play'}
          >
            {wantsPlayback ? (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
            ) : (
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                <polygon points="5,3 19,12 5,21" />
              </svg>
            )}
          </button>

          <span className="text-sm text-zinc-400 tabular-nums min-w-[80px]">
            {formatTime(currentTime)} / {formatTime(duration)}
          </span>

          <input
            type="range"
            min={0}
            max={duration || 0}
            step={0.1}
            value={seekValue}
            onPointerDown={handleSeekStart}
            onChange={handleSeekChange}
            onPointerUp={handleSeekEnd}
            onPointerCancel={handleSeekEnd}
            onKeyDown={handleSeekKeyDown}
            onKeyUp={handleSeekEnd}
            onBlur={handleSeekEnd}
            className="flex-1 h-1.5 rounded-full appearance-none bg-zinc-800 cursor-pointer
              [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:h-3.5
              [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-fuchsia-500 [&::-webkit-slider-thumb]:shadow-md
              [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:rounded-full
              [&::-moz-range-thumb]:bg-fuchsia-500 [&::-moz-range-thumb]:border-none"
          />

          {/* Mode switch — right side of seeker */}
          <div className="flex items-center gap-1 rounded-full border border-zinc-800 p-0.5 shrink-0">
            <button
              onClick={() => setMode('karaoke')}
              className={[
                'px-2.5 py-1 text-xs uppercase tracking-wide rounded-full transition',
                playbackMode === 'karaoke'
                  ? 'bg-zinc-100 text-zinc-950 font-medium'
                  : 'text-zinc-500 hover:text-zinc-300',
              ].join(' ')}
            >
              Karaoke
            </button>
            <button
              onClick={() => setMode('full')}
              className={[
                'px-2.5 py-1 text-xs uppercase tracking-wide rounded-full transition',
                playbackMode === 'full'
                  ? 'bg-zinc-100 text-zinc-950 font-medium'
                  : 'text-zinc-500 hover:text-zinc-300',
              ].join(' ')}
            >
              Full
            </button>
          </div>
        </div>
        {(audioLoading || audioError) && (
          <div className={`mt-1 text-xs ${audioError ? 'text-red-400' : 'text-zinc-500'}`}>
            {audioError || 'Buffering audio...'}
            {audioError && (
              <button onClick={handleRetry} className="ml-2 underline hover:text-red-200">Retry audio</button>
            )}
          </div>
        )}
      </div>

      {/* Divider */}
      <div className="shrink-0 mx-6 border-t border-zinc-900" />

      {/* Main Content: Lyrics Left, Queue Right — only these scroll */}
      <div className="flex-1 grid gap-0 md:grid-cols-[1fr_320px] min-h-0">
        {/* Lyrics — with visible container */}
        <div className="flex flex-col min-h-0 m-3 mr-0 rounded-2xl border border-zinc-900 bg-zinc-950/70 overflow-hidden">
          <div className="shrink-0 flex items-center justify-between gap-3 px-5 pt-3 pb-2">
            <h2 className="text-sm font-semibold text-zinc-500 uppercase tracking-wider">
              Lyrics
            </h2>
            <div className="flex items-center gap-3">
              <p className="text-xs text-zinc-600">{track?.lyrics.length ?? 0} lines</p>
              {canRefreshLyrics && (
                <button
                  type="button"
                  onClick={handleRefreshLyrics}
                  disabled={refreshingLyrics}
                  className="rounded-md border border-zinc-700 px-2.5 py-1 text-xs font-medium text-zinc-300 hover:border-fuchsia-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {refreshingLyrics ? 'Refreshing...' : 'Refresh lyrics'}
                </button>
              )}
            </div>
          </div>

          {(lyricsRefreshError || lyricsRefreshMessage) && (
            <div
              className={[
                'mx-5 mb-2 rounded-lg border px-3 py-2 text-xs',
                lyricsRefreshError
                  ? 'border-red-500/40 bg-red-500/10 text-red-200'
                  : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200',
              ].join(' ')}
            >
              {lyricsRefreshError || lyricsRefreshMessage}
            </div>
          )}

          <div className="flex-1 space-y-2 overflow-y-auto px-5 pb-4 min-h-0">
            {loading ? (
              <div className="flex flex-col items-center justify-center h-full gap-3">
                <div className="w-8 h-8 border-2 border-fuchsia-500 border-t-transparent rounded-full animate-spin" />
                <p className="text-zinc-400 text-sm">Loading lyrics...</p>
              </div>
            ) : error ? (
              <div className="flex flex-col items-center justify-center h-full gap-3 text-center">
                <p className="text-zinc-300 text-sm font-medium">{error}</p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    onClick={handleRetry}
                    className="rounded-lg bg-fuchsia-500 px-4 py-2 text-sm font-medium text-white hover:bg-fuchsia-400"
                  >
                    Try again
                  </button>
                  {nextQueueItem && (
                    <button
                      onClick={() => handlePlayFromQueue(nextQueueItem.videoId)}
                      className="rounded-lg bg-zinc-800 px-4 py-2 text-sm font-medium text-zinc-100 hover:bg-zinc-700"
                    >
                      Play next song
                    </button>
                  )}
                  <Link
                    href="/"
                    className="rounded-lg bg-zinc-100 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-zinc-200"
                  >
                    Back to home
                  </Link>
                </div>
              </div>
            ) : !track || track.lyrics.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-center px-6">
                <p className="text-zinc-300 text-sm font-medium">
                  Lyrics are unavailable for this track, but playback is ready.
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  You can still sing using karaoke or full mode.
                </p>
              </div>
            ) : (
              track.lyrics.map((line, index) => {
                const active = index === activeIndex
                return (
                  <div
                    key={`${line.start}-${index}`}
                    ref={active ? activeRef : null}
                    className={[
                      'rounded-lg border px-3 py-2 transition-all',
                      active
                        ? 'border-fuchsia-500 bg-fuchsia-500/10 text-white shadow-[0_0_30px_rgba(217,70,239,0.15)]'
                        : 'border-zinc-800/60 bg-zinc-900/40 text-zinc-400',
                    ].join(' ')}
                  >
                    <p className="text-xs text-zinc-500">{formatTimestamp(line.start)}</p>
                    <p className="mt-0.5 text-base leading-relaxed md:text-lg">{line.text}</p>
                  </div>
                )
              })
            )}
          </div>
        </div>

        {/* Now Playing + Queue */}
        <div className="flex flex-col min-h-0 border-l border-zinc-900 px-4 py-3">
          <div className="shrink-0 mb-4">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-500 uppercase tracking-wider">Now Playing</h2>
              <span className="text-xs text-zinc-600">{wantsPlayback && audioLoading ? "Buffering" : isPlaying ? "Playing" : "Paused"}</span>
            </div>

            <div className="rounded-lg border border-fuchsia-500/60 bg-fuchsia-500/10 p-3">
              <div className="flex items-start gap-3">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-md bg-zinc-100 text-zinc-950">
                  {isPlaying ? (
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                      <rect x="6" y="4" width="4" height="16" rx="1" />
                      <rect x="14" y="4" width="4" height="16" rx="1" />
                    </svg>
                  ) : (
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                      <polygon points="5,3 19,12 5,21" />
                    </svg>
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-zinc-100">
                    {track?.title || "Loading..."}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-zinc-400">
                    {loading
                      ? "Loading track..."
                      : audioError
                        ? "Audio unavailable"
                        : audioLoading
                          ? "Buffering audio..."
                          : track?.artist || "Unknown artist"}
                  </p>
                  <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className="h-full rounded-full bg-fuchsia-400"
                      style={{ width: `${progress}%` }}
                    />
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] tabular-nums text-zinc-500">
                    <span>{formatTime(currentTime)}</span>
                    <span>{formatTime(duration)}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="shrink-0 mb-2 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-500 uppercase tracking-wider">Queue</h2>
            <span className="text-xs text-zinc-600">{upcomingQueue.length} songs</span>
          </div>

          {upcomingQueue.length === 0 ? (
            <p className="text-zinc-500 text-sm">Queue is empty</p>
          ) : (
            <div className="flex-1 space-y-2 overflow-y-auto pr-2 min-h-0">
              {upcomingQueue.map((item, index) => (
                <div
                  key={item.videoId}
                  className="p-3 rounded-lg border border-zinc-800 bg-zinc-900/50"
                >
                  <div className="flex items-center gap-2 mb-1">
                    <span className="w-5 h-5 flex items-center justify-center bg-zinc-800 rounded-full text-xs shrink-0">
                      {index + 1}
                    </span>
                    <p className="font-medium text-sm truncate">{item.title}</p>
                  </div>
                  <p className="text-xs text-zinc-400 truncate ml-7">{item.artist}</p>
                  <div className="flex items-center gap-2 mt-2 ml-7">
                    <button
                      onClick={() => handlePlayFromQueue(item.videoId)}
                      className="px-2 py-1 rounded bg-zinc-100 text-zinc-950 text-xs font-medium hover:bg-zinc-200"
                    >
                      Play
                    </button>
                    <button
                      onClick={() => handleRemoveFromQueue(item.videoId)}
                      className="px-2 py-1 rounded bg-zinc-800 text-zinc-200 text-xs font-medium hover:bg-zinc-700"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function formatTimestamp(seconds: number) {
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

function formatTime(t: number) {
  if (!isFinite(t)) return '0:00'
  const m = Math.floor(t / 60)
  const s = Math.floor(t % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}
