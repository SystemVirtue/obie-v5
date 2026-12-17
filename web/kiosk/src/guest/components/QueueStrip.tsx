import type { GuestQueueRow } from '../api';

interface QueueStripProps {
  queue: GuestQueueRow[];
}

/**
 * The venue's next song, sitting directly above the guest's own queue
 * position so the two read top-to-bottom: "Up next — X", then "#2 in the
 * queue — your song". Now playing lives in the header instead, next to the
 * venue wordmark.
 */
export function QueueStrip({ queue }: QueueStripProps) {
  const upNext = queue.find((row) => row.kind === 'next');

  if (!upNext) return null;

  return (
    <div className="flex items-center gap-2.5 rounded-xl bg-white/5 px-3 py-2">
      <span className="shrink-0 text-[10px] font-bold uppercase tracking-widest text-white/35">
        Up next
      </span>
      <p className="min-w-0 flex-1 truncate text-[13px] text-white/75">
        {upNext.title || 'Unknown'}
        {upNext.artist ? <span className="text-white/40"> — {upNext.artist}</span> : null}
      </p>
    </div>
  );
}

/** The song the venue is hearing right now, for the header block. */
export function nowPlayingFrom(queue: GuestQueueRow[]): GuestQueueRow | null {
  return queue.find((row) => row.kind === 'now_playing') ?? null;
}
