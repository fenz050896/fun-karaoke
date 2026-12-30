import { useRef, type PointerEvent } from 'react'

interface QueueHandleProps {
  title: string
  disabled: boolean
  onMove: (videoId: string, target: string) => void
}

export default function QueueHandle({ title, disabled, onMove }: QueueHandleProps) {
  const target = useRef<HTMLElement | null>(null)

  function highlight(row: HTMLElement | null) {
    target.current?.classList.remove('ring-2', 'ring-inset', 'ring-fuchsia-500')
    target.current = row
    row?.classList.add('ring-2', 'ring-inset', 'ring-fuchsia-500')
  }

  function drag(event: PointerEvent<HTMLButtonElement>) {
    const button = event.currentTarget
    if (!button.hasPointerCapture(event.pointerId)) return
    const list = button.closest<HTMLElement>('[data-queue-list]')
    if (!list) return
    const bounds = list.getBoundingClientRect()
    if (event.clientY < bounds.top + 24) list.scrollTop -= 12
    if (event.clientY > bounds.bottom - 24) list.scrollTop += 12
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-song]')
    highlight(row && list.contains(row) && !row.contains(button) ? row : null)
  }

  return (
    <button
      type="button"
      aria-label={`Reorder ${title}`}
      title="Drag or use the up and down arrow keys"
      className="shrink-0 touch-none cursor-grab active:cursor-grabbing p-2 -mx-2 text-zinc-400 hover:text-fuchsia-500 disabled:opacity-40"
      disabled={disabled}
      onPointerDown={event => {
        if (event.isPrimary && event.button === 0) event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={drag}
      onPointerUp={event => {
        drag(event)
        const source = event.currentTarget.closest<HTMLElement>('[data-song]')?.dataset.song
        const destination = target.current?.dataset.song
        highlight(null)
        if (source && destination) onMove(source, destination)
      }}
      onLostPointerCapture={() => highlight(null)}
      onKeyDown={event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        const row = event.currentTarget.closest<HTMLElement>('[data-song]')
        if (!row) return
        const sibling = event.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling
        const destination = sibling?.getAttribute('data-song')
        if (row.dataset.song && destination) onMove(row.dataset.song, destination)
      }}
    >
      <svg width="14" height="20" viewBox="0 0 14 20" fill="currentColor" aria-hidden="true">
        {[4, 10, 16].map(y => (
          <g key={y}><circle cx="4" cy={y} r="1.5" /><circle cx="10" cy={y} r="1.5" /></g>
        ))}
      </svg>
    </button>
  )
}
