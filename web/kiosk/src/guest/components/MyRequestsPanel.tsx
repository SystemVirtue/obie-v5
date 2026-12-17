import type { GuestActiveRequest, GuestStagedRequest } from '../api';
import { formatDuration } from './ResultRow';

interface MyRequestsPanelProps {
  active: GuestActiveRequest | null;
  staged: GuestStagedRequest[];
  /** The staged request currently being cancelled, so its row can show a spinner. */
  cancellingId: string | null;
  onCancel: (request: GuestStagedRequest) => void;
}

/**
 * EDIT FOUR — the guest's whole position in one place: the song in the queue
 * plus everything they lined up behind it.
 *
 * The queue only ever holds one song per device, so a second pick has to go
 * somewhere. It parks here, and the server moves it in on its own once the
 * guest's current song plays — which is why the note under the list is a
 * promise the page has to keep rather than a hint.
 */
export function MyRequestsPanel({
  active,
  staged,
  cancellingId,
  onCancel,
}: MyRequestsPanelProps) {
  if (!active && staged.length === 0) return null;

  return (
    <section
      aria-labelledby="my-requests-title"
      className="rounded-2xl border-2 border-amber-400/35 bg-white/[0.06] px-3.5 py-3"
    >
      <h2
        id="my-requests-title"
        className="text-[13px] font-bold uppercase tracking-[0.18em] text-amber-200/80"
      >
        My Requests
      </h2>

      <ul className="mt-2 space-y-1.5">
        {active && (
          <li className="flex items-center gap-2.5">
            <QueueBadge position={active.position} />
            <div className="min-w-0 flex-1">
              {active.position === 1 && (
                <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-amber-300">
                  Up next
                </p>
              )}
              <p className="truncate text-[14px] font-semibold leading-snug text-white">
                {active.title}
              </p>
              <p className="truncate text-[12px] leading-snug text-white/50">
                {active.artist || 'Unknown artist'}
              </p>
            </div>
          </li>
        )}

        {staged.map((request) => {
          const busy = cancellingId === request.id;
          const duration = formatDuration(request.duration);

          return (
            <li key={request.id} className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/8 text-white/40">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-3.5 w-3.5">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 8v4l3 2" />
                </svg>
              </span>

              <div className="min-w-0 flex-1">
                <p className="truncate text-[14px] font-medium leading-snug text-white/80">
                  {request.title}
                </p>
                <p className="truncate text-[12px] leading-snug text-white/40">
                  {request.artist || 'Unknown artist'}
                  {duration ? ` · ${duration}` : ''}
                </p>
              </div>

              <button
                type="button"
                onClick={() => onCancel(request)}
                disabled={cancellingId !== null}
                aria-label={`Cancel ${request.title}`}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white/45 transition active:bg-white/10 active:text-white disabled:opacity-40"
              >
                {busy ? (
                  <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-amber-400" />
                ) : (
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" className="h-4 w-4">
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                )}
              </button>
            </li>
          );
        })}
      </ul>

      {staged.length > 0 && (
        <p className="mt-2.5 text-[11.5px] leading-snug text-white/40">
          Will be added to the queue when your current request plays.
        </p>
      )}
    </section>
  );
}

/** The `#N` chip. `queue.position` is already the count of songs ahead. */
function QueueBadge({ position }: { position: number | null }) {
  const label =
    typeof position !== 'number' || position < 0
      ? 'In queue'
      : position === 0
        ? 'Now'
        : `#${position}`;

  return (
    <span
      className="flex h-7 min-w-7 shrink-0 items-center justify-center rounded-full bg-amber-400/20 px-1.5 text-[12px] font-bold text-amber-300"
      aria-label={
        typeof position === 'number' && position >= 1
          ? `Position ${position} in the queue`
          : undefined
      }
    >
      {label}
    </span>
  );
}