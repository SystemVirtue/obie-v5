import type { GuestSearchResult } from '../api';

interface ResultRowProps {
  result: GuestSearchResult;
  disabled: boolean;
  submitting: boolean;
  onAdd: (result: GuestSearchResult) => void;
}

export function formatDuration(seconds: number | null): string | null {
  if (!seconds || seconds <= 0) return null;
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function ResultRow({ result, disabled, submitting, onAdd }: ResultRowProps) {
  const duration = formatDuration(result.duration);

  return (
    <li className="flex items-center gap-3 rounded-2xl bg-white/5 p-2.5">
      <div className="h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-white/10">
        {result.thumbnail ? (
          <img
            src={result.thumbnail}
            alt=""
            loading="lazy"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-white/25">
            <svg viewBox="0 0 24 24" fill="currentColor" className="h-6 w-6">
              <path d="M9 18V6l10-2v12" />
            </svg>
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-semibold leading-snug text-white">{result.title}</p>
        <p className="truncate text-[13px] leading-snug text-white/55">
          {result.artist || 'Unknown artist'}
        </p>
        <div className="mt-1 flex items-center gap-2 text-[11px] uppercase tracking-wide text-white/35">
          {/* Only YouTube rows are badged: the venue's own catalogue is the
              baseline, so marking it on every row would be noise. */}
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

      <button
        type="button"
        onClick={() => onAdd(result)}
        disabled={disabled || submitting}
        className="h-12 shrink-0 rounded-xl bg-amber-400 px-5 text-[16px] font-bold text-black transition active:scale-95 disabled:opacity-40 sm:text-[17px]"
      >
        {submitting ? 'Adding…' : 'Add'}
      </button>
    </li>
  );
}
