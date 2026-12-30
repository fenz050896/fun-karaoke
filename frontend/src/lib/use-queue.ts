import { useCallback, useEffect, useRef, useState } from 'react'
import { getQueue, moveQueueItem, removeFromQueue } from './api'

type Song = { videoId: string; title: string; artist: string }

export function useQueue() {
  const [queue, setQueue] = useState<Song[]>([])
  const [queueError, setQueueError] = useState<string | null>(null)
  const [moving, setMoving] = useState(false)
  const requestId = useRef(0)

  const refreshQueue = useCallback(() => {
    const id = ++requestId.current
    return getQueue().then(data => {
      if (id === requestId.current) setQueue(data.queue || [])
    }).catch(() => {
      if (id === requestId.current) setQueueError('Failed to load queue')
    })
  }, [])

  useEffect(() => {
    void refreshQueue()
  }, [refreshQueue])

  async function removeSong(videoId: string) {
    setQueueError(null)
    try {
      await removeFromQueue(videoId)
      await refreshQueue()
      return true
    } catch (error) {
      setQueueError(error instanceof Error ? error.message : 'Failed to remove song')
      await refreshQueue()
      return false
    }
  }

  async function moveSong(videoId: string, target: string) {
    if (moving || videoId === target) return
    setMoving(true)
    setQueueError(null)
    try {
      await moveQueueItem(videoId, target)
    } catch (error) {
      setQueueError(error instanceof Error ? error.message : 'Failed to move song')
    } finally {
      await refreshQueue()
      setMoving(false)
    }
  }

  return { queue, queueError, refreshQueue, removeSong, moveSong, moving }
}
