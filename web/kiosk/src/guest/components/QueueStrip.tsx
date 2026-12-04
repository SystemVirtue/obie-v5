import type { GuestQueueRow } from '../api';

interface QueueStripProps {
  queue: GuestQueueRow[];
}

/**
 * Read-only view of what the venue is hearing right now. Guests cannot see the
 * full queue on the kiosk, so this is the only place the next song is visible.
 */
export function QueueStrip({ queue }: QueueStripProps) {
  const nowPlaying = queue.find((row) => row.kind === 'now_playing');
  const upNext = queue.find((row) => row.kind === 'next');

  if (!nowPlaying && !upNext) return null;

  return (
    <div className="space-y-1.5">
      {nowPlaying && <QueueLine label="Now playing" row={nowPlaying} accent />}
      {upNext && <QueueLine label="Up next" row={upNext} />}
    </div>
  );
}

function QueueLine({ label, row, accent }: { label: string; row: GuestQueueRow; accent?: boolean }) {
  return (
    <div className="flex items-center gap-2.5 rounded-xl bg-white/5 px-3 py-2">
      <span
        className={`shrink-0 text-[10px] font-bold uppercase tracking-widest ${
          accent ? 'text-amber-400' : 'text-white/35'
        }`}
      >
        {label}
      </span>
      <p className="min-w-0 flex-1 truncate text-[13px] text-white/75">
        {row.title || 'Unknown'}
        {row.artist ? <span className="text-white/40"> — {row.artist}</span> : null}
      </p>
    </div>
  );
}
