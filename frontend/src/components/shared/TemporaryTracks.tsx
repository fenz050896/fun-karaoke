import Link from 'next/link'

type TemporarySong = { videoId: string; title: string; artist: string }

export default function TemporaryTracks({ songs }: { songs: TemporarySong[] }) {
  if (!songs.length) return null

  return (
    <section className="mb-6">
      <h2 className="font-bold">Temporary tracks</h2>
      <p className="my-2 text-sm text-zinc-500 dark:text-zinc-400">
        Tracks expire after an hour of inactivity or a server restart.
      </p>
      {songs.map(song => (
        <div key={song.videoId} className="flex items-center justify-between gap-3 py-2">
          <p className="truncate">{song.title} · {song.artist}</p>
          <Link href={`/karaoke/${song.videoId}`} className="rounded-lg bg-fuchsia-600 px-4 py-2 text-sm font-semibold text-white">
            Play
          </Link>
        </div>
      ))}
    </section>
  )
}
