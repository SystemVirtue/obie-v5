import { forwardRef } from 'react';

interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  /** Run the search. Fired by the trailing button and by the keyboard's search key. */
  onSubmit: () => void;
  disabled?: boolean;
}

/**
 * The search field. Uses a native `<input type="search">` so the phone's own
 * keyboard and its search key are available; `enterKeyHint` makes that key say
 * "search" on iOS and Android.
 *
 * Searching is an explicit action, never a side effect of typing: the field is
 * wrapped in a form so the phone keyboard's search key submits it, and the
 * trailing button is the visible submit. A search costs a shared, daily-capped
 * YouTube quota unit, so a per-keystroke request is money.
 *
 * The font size is deliberately generous, and never below 16px: anything
 * smaller makes iOS Safari zoom the page on focus, which would break the layout
 * mid-flow. It steps up on wider screens, where there is room to spare, rather
 * than being fixed at the phone size everywhere.
 */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  { value, onChange, onSubmit, disabled },
  ref
) {
  return (
    <form
      className="relative"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <input
        ref={ref}
        type="search"
        inputMode="search"
        enterKeyHint="search"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Search for a song or artist"
        aria-label="Search for a song or artist"
        className="h-16 w-full select-text rounded-2xl border border-white/15 bg-white/10 pl-5 pr-28 text-[19px] text-white placeholder:text-[17px] placeholder:text-white/40 focus:border-amber-400/70 focus:outline-none focus:ring-2 focus:ring-amber-400/30 disabled:opacity-50 sm:h-[4.5rem] sm:text-[21px] sm:placeholder:text-[19px] [&::-webkit-search-cancel-button]:hidden"
      />

      {value.length > 0 && !disabled && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label="Clear search"
          className="absolute right-16 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full text-white/50 transition active:bg-white/10"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-5 w-5">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      )}

      <button
        type="submit"
        disabled={disabled}
        aria-label="Search"
        className="absolute right-2.5 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-xl bg-amber-400 text-black transition active:bg-amber-300 disabled:opacity-40"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          className="h-6 w-6"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
      </button>
    </form>
  );
});
