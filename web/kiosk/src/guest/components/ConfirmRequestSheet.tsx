import { useEffect, useRef } from 'react';

import type { GuestSearchResult } from '../api';
import { formatDuration } from './ResultRow';

interface ConfirmRequestSheetProps {
  /** The song awaiting confirmation, or null when the sheet is closed. */
  result: GuestSearchResult | null;
  submitting: boolean;
  onConfirm: (result: GuestSearchResult) => void;
  onCancel: () => void;
}

/**
 * EDIT THREE — the last step before a song enters the venue's queue.
 *
 * A tap on "Add" in a list is easy to miss on a phone in a dark venue, and a
 * wrong request costs the guest their one slot. So the request is not sent
 * until the guest has seen the song that will play: artwork, title, artist and
 * where it came from, with the two decisions side by side.
 */
export function ConfirmRequestSheet({
  result,
  submitting,
  onConfirm,
  onCancel,
}: ConfirmRequestSheetProps) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const open = result !== null;

  useEffect(() => {
    if (!open) return;

    // Confirming is the affirmative action, so it takes focus: a guest who
    // tapped Add deliberately can press their keyboard's enter/return.
    confirmRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel]);

  if (!result) return null;

  const duration = formatDuration(result.duration);

  return (
    <div className="fixed inset-0 z-30 flex flex-col justify-end">
      {/* Backdrop doubles as a cancel target: tapping outside dismisses, which
          is what the gesture reads as. */}
      <button
        type="button"
        aria-label="Cancel"
        tabIndex={-1}
        onClick={onCancel}
        className="absolute inset-0 bg-black/70 backdrop-blur-[2px]"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-request-title"
        className="relative rounded-t-3xl border-t border-white/15 bg-[#151515] px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-5 shadow-[0_-20px_60px_rgba(0,0,0,0.8)]"
      >
        <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-amber-300/80">
          Confirm your request
        </p>

        <div className="mt-3.5 flex items-center gap-3.5">
          <div className="h-20 w-20 shrink-0 overflow-hidden rounded-2xl bg-white/10">
            {result.thumbnail ? (
              <img src={result.thumbnail} alt="" className="h-full w-full object-cover" />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-white/25">
                <svg viewBox="0 0 24 24" fill="currentColor" className="h-8 w-8">
                  <path d="M9 18V6l10-2v12" />
                </svg>
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <h2
              id="confirm-request-title"
              className="text-[19px] font-bold leading-snug text-white"
            >
              {result.title}
            </h2>
            <p className="mt-0.5 truncate text-[15px] leading-snug text-white/60">
              {result.artist || 'Unknown artist'}
            </p>
            <div className="mt-1.5 flex items-center gap-2 text-[11px] uppercase tracking-wide text-white/35">
              {result.source === 'youtube' && (
                <span className="rounded bg-white/10 px-1.5 py-0.5 font-semibold text-white/70">
                  YouTube
                </span>
              )}
              {result.is_karaoke && (
                <span className="rounded bg-amber-400/20 px-1.5 py-0.5 font-semibold text-amber-300">
                  Karaoke
                </span>
              )}
              {duration && <span className="font-mono">{duration}</span>}
            </div>
          </div>
        </div>

        <button
          ref={confirmRef}
          type="button"
          onClick={() => onConfirm(result)}
          disabled={submitting}
          className="mt-5 flex h-14 w-full items-center justify-center rounded-2xl bg-amber-400 text-[17px] font-bold text-black transition active:scale-[0.98] disabled:opacity-50"
        >
          {submitting ? 'Adding…' : 'Add to queue'}
        </button>

        <button
          type="button"
          onClick={onCancel}
          className="mt-2.5 flex h-12 w-full items-center justify-center rounded-2xl text-[15px] font-semibold text-white/60 transition active:bg-white/10"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}