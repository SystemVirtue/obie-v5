import { GUEST_SEARCH_MODES, type GuestModeAvailability, type GuestSearchMode } from '../api';

interface ModeRadioProps {
  value: GuestSearchMode;
  /** Which modes the venue can actually deliver. Unavailable ones are hidden. */
  modes: GuestModeAvailability;
  onChange: (mode: GuestSearchMode) => void;
}

/**
 * Copy for the three media modes. The full label is two words wide, which will
 * not fit three-abreast on a phone, so each option shows its primary word large
 * and the qualifier small underneath — the whole label stays on screen at
 * 320px without shrinking the type past legibility.
 */
const MODE_COPY: Record<GuestSearchMode, { label: string; hint: string; title: string }> = {
  karaoke: {
    label: 'Karaoke',
    hint: 'Singalong',
    title: 'Karaoke / Singalong — the karaoke collection plus karaoke search results',
  },
  library: {
    label: 'Library',
    hint: 'Search',
    title: 'Library / Search Collection — the whole catalogue and search results, without karaoke',
  },
  all: {
    label: 'All',
    hint: 'Media',
    title: 'All Media — karaoke and everything else together',
  },
};

/**
 * The three-way media filter, replacing the old pair of independent source
 * toggles. It is a radio group, not a set of switches: exactly one mode is
 * active at a time, and there is no "nothing selected" state that would leave
 * the guest staring at an empty list.
 */
export function ModeRadio({ value, modes, onChange }: ModeRadioProps) {
  const visible = GUEST_SEARCH_MODES.filter((mode) => modes[mode]);

  // One visible option is not a choice, so it collapses to a plain label.
  if (visible.length < 2) return null;

  return (
    <div
      role="radiogroup"
      aria-label="What to search"
      className="flex gap-1.5 rounded-2xl bg-white/8 p-1.5"
    >
      {visible.map((mode) => {
        const selected = mode === value;
        const copy = MODE_COPY[mode];

        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={copy.title}
            title={copy.title}
            onClick={() => onChange(mode)}
            className={`flex min-w-0 flex-1 flex-col items-center justify-center rounded-xl border-2 px-1 py-1.5 transition ${
              selected
                ? 'border-amber-300 bg-amber-400 text-black'
                : 'border-amber-400/40 text-white/70 active:bg-white/10'
            }`}
          >
            <span className="text-[13px] font-bold leading-tight">{copy.label}</span>
            <span
              className={`text-[10px] font-semibold uppercase leading-tight tracking-wide ${
                selected ? 'text-black/60' : 'text-white/35'
              }`}
            >
              {copy.hint}
            </span>
          </button>
        );
      })}
    </div>
  );
}