import { forwardRef } from 'react';

interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

/**
 * The search field. Uses a native `<input type="search">` so the phone's own
 * keyboard and its search key are available; `enterKeyHint` makes that key say
 * "search" on iOS and Android.
 *
 * The font size is deliberately generous, and never below 16px: anything
 * smaller makes iOS Safari zoom the page on focus, which would break the layout
 * mid-flow. It steps up on wider screens, where there is room to spare, rather
 * than being fixed at the phone size everywhere.
 */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  { value, onChange, disabled },
  ref
) {
  return (
    <div className="relative">
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        className="pointer-events-none absolute left-4 top-1/2 h-6 w-6 -translate-y-1/2 text-white/40"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>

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
        className="h-16 w-full select-text rounded-2xl border border-white/15 bg-white/10 pl-14 pr-14 text-[19px] text-white placeholder:text-[17px] placeholder:text-white/40 focus:border-amber-400/70 focus:outline-none focus:ring-2 focus:ring-amber-400/30 disabled:opacity-50 sm:h-[4.5rem] sm:text-[21px] sm:placeholder:text-[19px] [&::-webkit-search-cancel-button]:hidden"
      />

      {value.length > 0 && !disabled && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label="Clear search"
          className="absolute right-2 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full text-white/50 transition active:bg-white/10"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="h-5 w-5">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      )}
    </div>
  );
});
