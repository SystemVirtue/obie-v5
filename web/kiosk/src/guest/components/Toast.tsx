interface ToastProps {
  message: string;
  tone: 'error' | 'info';
  onDismiss: () => void;
}

/**
 * Single-line feedback above the active-request bar. Deliberately not a modal:
 * a guest should never be blocked from searching by an error.
 */
export function Toast({ message, tone, onDismiss }: ToastProps) {
  const palette =
    tone === 'error'
      ? 'border-red-400/30 bg-red-500/15 text-red-100'
      : 'border-white/15 bg-white/10 text-white/85';

  return (
    <div
      role="status"
      aria-live="polite"
      className={`pointer-events-auto mx-4 mb-2 flex items-start gap-2 rounded-xl border px-3 py-2.5 text-[13px] leading-snug ${palette}`}
    >
      <span className="flex-1">{message}</span>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss"
        className="-mr-1 -mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-current opacity-60 transition active:bg-white/10"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-4 w-4">
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </div>
  );
}
