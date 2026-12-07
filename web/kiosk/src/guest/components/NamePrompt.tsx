import { useEffect, useRef, useState } from 'react';

interface NamePromptProps {
  /** Null when the prompt is closed. */
  open: boolean;
  submitting: boolean;
  onSubmit: (name: string) => void;
  onSkip: () => void;
}

const MIN_NAME = 2;
const MAX_NAME = 24;

/**
 * Asked once per device, on the first visit. The name is not decoration: it is
 * what the venue uses to call a guest's song, and what makes "My Requests"
 * legible when a phone is passed around a table.
 *
 * Skippable, because a cover charge at the door is not worth a blocked request.
 */
export function NamePrompt({ open, submitting, onSubmit, onSkip }: NamePromptProps) {
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const trimmed = value.trim();
  const tooShort = trimmed.length > 0 && trimmed.length < MIN_NAME;

  useEffect(() => {
    if (!open) return;
    setValue('');
    // Mobile keyboards only open on a focus inside the same gesture that shows
    // the sheet, so this is a best-effort convenience, not a guarantee.
    const handle = window.setTimeout(() => inputRef.current?.focus(), 60);
    return () => window.clearTimeout(handle);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onSkip();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onSkip]);

  if (!open) return null;

  const valid = trimmed.length >= MIN_NAME;

  return (
    <div className="fixed inset-0 z-30 flex flex-col justify-end">
      <button
        type="button"
        aria-label="Skip"
        tabIndex={-1}
        onClick={onSkip}
        className="absolute inset-0 bg-black/70 backdrop-blur-[2px]"
      />

      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="name-prompt-title"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && !submitting) onSubmit(trimmed);
        }}
        className="relative rounded-t-3xl border-t border-white/15 bg-[#151515] px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-5 shadow-[0_-20px_60px_rgba(0,0,0,0.8)]"
      >
        <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-amber-300/80">
          One quick thing
        </p>

        <h2 id="name-prompt-title" className="mt-2 text-[21px] font-bold leading-tight text-white">
          What should we call you?
        </h2>
        <p className="mt-1.5 text-[14px] leading-snug text-white/55">
          So the room knows whose song is playing.
        </p>

        <input
          ref={inputRef}
          value={value}
          onChange={(event) => setValue(event.target.value.slice(0, MAX_NAME))}
          maxLength={MAX_NAME}
          autoComplete="off"
          autoCapitalize="words"
          enterKeyHint="done"
          aria-label="Your name"
          placeholder="First name or nickname"
          className="mt-4 h-14 w-full rounded-2xl border border-white/15 bg-black/50 px-4 text-[18px] font-medium text-white outline-none transition placeholder:text-white/30 focus:border-amber-400/70"
        />

        {tooShort && (
          <p className="mt-1.5 text-[12px] text-amber-300/90">
            Please use at least {MIN_NAME} characters.
          </p>
        )}

        <button
          type="submit"
          disabled={!valid || submitting}
          className="mt-4 flex h-14 w-full items-center justify-center rounded-2xl bg-amber-400 text-[17px] font-bold text-black transition active:scale-[0.98] disabled:opacity-40"
        >
          {submitting ? 'Saving…' : 'Save'}
        </button>

        <button
          type="button"
          onClick={onSkip}
          className="mt-2.5 flex h-12 w-full items-center justify-center rounded-2xl text-[15px] font-semibold text-white/60 transition active:bg-white/10"
        >
          Skip
        </button>
      </form>
    </div>
  );
}