import type { GuestActiveRequest } from '../api';

interface ActiveRequestBarProps {
  active: GuestActiveRequest;
  /** How many requests this device currently has waiting. */
  count: number;
  /** The operator-configured cap (`max_active_requests_per_device`). */
  maxActive: number;
  /** EDIT FOUR: songs parked behind the active one, waiting their turn. */
  stagedCount: number;
}

/**
 * Pinned to the bottom of the screen for as long as the guest has a song in
 * the queue: which song it is and how close it is to playing.
 *
 * Since EDIT FOUR an occupied slot no longer blocks a request, so this bar
 * reports position rather than forbidding another tap; anything lined up
 * behind it is summarised with a "+N lined up" chip.
 */
export function ActiveRequestBar({
  active,
  count,
  maxActive,
  stagedCount,
}: ActiveRequestBarProps) {
  const atLimit = count >= maxActive;
  // `active.position` is the song's own row in `queue.position`, where the
  // player pins the song it is playing to position 0 and numbers everything
  // still waiting from 1. So the raw value *is* the number of songs ahead —
  // adding one counted the now-playing song as if it were still a request.
  const position =
    typeof active.position === 'number' && active.position > 0 ? active.position : null;
  // Polling re-reads the position every few seconds, so this advances on its
  // own as the queue drains: #3 → #2 → "Up next - #1 in the queue".
  const heading = position
    ? position === 1
      ? 'Up next - #1 in the queue'
      : `#${position} in the queue`
    : typeof active.position === 'number' && active.position === 0
      ? 'Playing now'
      : maxActive <= 1
        ? 'Your song is in the queue'
        : atLimit
          ? `You have ${count} of ${maxActive} requests in the queue`
          : `You have ${count} of ${maxActive} — you can add ${maxActive - count} more`;

  return (
    <div className="border-t border-amber-400/25 bg-amber-400/10 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div className="flex items-center gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-400/20 text-amber-300">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" className="h-4 w-4">
            <path d="m5 13 4 4L19 7" />
          </svg>
        </span>

        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-bold leading-snug text-amber-200">{heading}</p>
          <p className="truncate text-[13px] leading-snug text-white/60">
            {active.title}
            {active.artist ? ` — ${active.artist}` : ''}
          </p>
        </div>

        {stagedCount > 0 && (
          <span className="shrink-0 rounded-full bg-white/10 px-2 py-1 text-[11px] font-semibold text-white/70">
            +{stagedCount} lined up
          </span>
        )}
      </div>
    </div>
  );
}
