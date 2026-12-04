import type { GuestActiveRequest } from '../api';

interface ActiveRequestBarProps {
  active: GuestActiveRequest;
}

/**
 * Pinned to the bottom of the screen for as long as the guest has a song in
 * the queue. This is the single most important piece of feedback in the flow —
 * it is what stops a guest from tapping "Add" again.
 */
export function ActiveRequestBar({ active }: ActiveRequestBarProps) {
  return (
    <div className="border-t border-amber-400/25 bg-amber-400/10 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div className="flex items-center gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-400/20 text-amber-300">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" className="h-4 w-4">
            <path d="m5 13 4 4L19 7" />
          </svg>
        </span>

        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-bold leading-snug text-amber-200">
            You already have a request in the queue
          </p>
          <p className="truncate text-[13px] leading-snug text-white/60">
            {active.title}
            {active.artist ? ` — ${active.artist}` : ''}
            {typeof active.position === 'number' && active.position >= 0
              ? ` · #${active.position + 1} in line`
              : ''}
          </p>
        </div>
      </div>
    </div>
  );
}
