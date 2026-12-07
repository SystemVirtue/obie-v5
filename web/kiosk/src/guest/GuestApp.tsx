import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import {
  fetchGuestStatus,
  guestErrorMessage,
  GuestError,
  requestSong,
  searchMedia,
  startGuestSession,
  type GuestActiveRequest,
  type GuestQueueRow,
  type GuestSearchResult,
  type GuestSourceAvailability,
} from './api';
import {
  clearSession,
  clearVenueToken,
  getDeviceId,
  loadSession,
  loadVenueToken,
  saveSession,
  saveVenueToken,
  venueTokenFromUrl,
  type StoredSession,
} from './storage';
import { ActiveRequestBar } from './components/ActiveRequestBar';
import { QueueStrip } from './components/QueueStrip';
import { ResultRow } from './components/ResultRow';
import { SearchInput } from './components/SearchInput';
import { Toast } from './components/Toast';

/** Queue display refresh. Kept above 10 s so a full venue of phones stays cheap. */
const SNAPSHOT_POLL_MS = 12_000;
/** Expiry countdown + session validity re-check. */
const STATUS_REFRESH_MS = 30_000;
const SEARCH_DEBOUNCE_MS = 350;
const MIN_QUERY_LENGTH = 3;
const TOAST_MS = 5_000;
/** Venue this guest build is branded for. */
const VENUE_NAME = 'Outside Obie';

type Phase = 'booting' | 'needs-venue' | 'ready' | 'expired' | 'unavailable';

interface ToastState {
  message: string;
  tone: 'error' | 'info';
}

export function GuestApp() {
  const [phase, setPhase] = useState<Phase>('booting');
  const [session, setSession] = useState<StoredSession | null>(null);
  const [maxActive, setMaxActive] = useState(1);

  const [query, setQuery] = useState('');
  // Guest intent. Both default to showing everything the venue offers; the
  // effective flags below are what actually reaches the server.
  const [includeKaraoke, setIncludeKaraoke] = useState(true);
  const [includeYouTube, setIncludeYouTube] = useState(true);
  const [sources, setSources] = useState<GuestSourceAvailability>({
    karaoke: true,
    youtube: false,
  });
  const [results, setResults] = useState<GuestSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);

  const [pendingId, setPendingId] = useState<string | null>(null);
  const [active, setActive] = useState<GuestActiveRequest | null>(null);
  const [activeCount, setActiveCount] = useState(0);
  const [queue, setQueue] = useState<GuestQueueRow[]>([]);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [msLeft, setMsLeft] = useState(0);
  const [keyboardInset, setKeyboardInset] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const searchGeneration = useRef(0);
  const booted = useRef(false);
  const reEstablishing = useRef(false);

  const showToast = useCallback((message: string, tone: ToastState['tone'] = 'error') => {
    setToast({ message, tone });
  }, []);

  /** Adopt the server's view of which sources exist, without churning state. */
  const applySources = useCallback((next: GuestSourceAvailability) => {
    setSources((current) =>
      current.karaoke === next.karaoke && current.youtube === next.youtube ? current : next
    );
  }, []);

  // A guest can only narrow what the venue allows, never widen it. The server
  // ANDs the same flags, so this is a mirror for the UI rather than the
  // enforcement point — but it keeps the chips honest and the query consistent.
  const effectiveKaraoke = includeKaraoke && sources.karaoke;
  const effectiveYouTube = includeYouTube && sources.youtube;

  /** End the visit: drop the session *and* the cached venue token. */
  const endVisit = useCallback(() => {
    clearSession();
    clearVenueToken();
    setSession(null);
    setActive(null);
    setActiveCount(0);
    setQueue([]);
    setPhase('expired');
  }, []);

  /**
   * Exchange the venue token for a fresh session. Used on first load and when
   * the server reports that the current session is no longer valid.
   */
  const establish = useCallback(async (): Promise<boolean> => {
    const venueToken = venueTokenFromUrl() ?? loadVenueToken();
    if (!venueToken) {
      setPhase('needs-venue');
      return false;
    }
    saveVenueToken(venueToken);

    try {
      const info = await startGuestSession(venueToken, getDeviceId());
      const next = { token: info.token, expiresAt: info.expiresAt };
      saveSession(next.token, next.expiresAt);
      setSession(next);
      setMaxActive(info.maxActiveRequests);
      applySources(info.sources);
      setPhase('ready');
      return true;
    } catch (error) {
      if (error instanceof GuestError) {
        if (error.code === 'feature_disabled') {
          setPhase('unavailable');
          return false;
        }
        if (error.code === 'rate_limited') {
          showToast(guestErrorMessage(error));
          setPhase('needs-venue');
          return false;
        }
      }
      showToast(
        error instanceof GuestError
          ? guestErrorMessage(error)
          : 'Could not start your session — please try again'
      );
      setPhase('needs-venue');
      return false;
    }
  }, [applySources, showToast]);

  /* ------------------------------------------------------------- bootstrap */

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;

    void (async () => {
      const stored = loadSession();
      if (stored) {
        setSession(stored);
        setPhase('ready');
        return;
      }
      await establish();
    })();
  }, [establish]);

  /* ------------------------------------------------------------ queue poll */

  const refreshStatus = useCallback(async (token: string) => {
    try {
      const {
        active: nextActive,
        activeCount: nextCount,
        maxActive: nextMax,
        queue: nextQueue,
      } = await fetchGuestStatus(token);
      setActive(nextActive);
      setActiveCount(nextCount);
      setMaxActive(nextMax);
      setQueue(nextQueue);
    } catch (error) {
      if (!(error instanceof GuestError)) return;
      if (error.code !== 'session_expired') return;

      // The session lapsed server-side. Try the venue token once before
      // sending the guest back to the QR code.
      if (reEstablishing.current) return;
      reEstablishing.current = true;
      try {
        const ok = await establish();
        if (!ok) endVisit();
      } finally {
        reEstablishing.current = false;
      }
    }
  }, [endVisit, establish]);

  useEffect(() => {
    if (phase !== 'ready' || !session) return;

    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      void refreshStatus(session.token);
    };

    tick();
    const handle = window.setInterval(tick, SNAPSHOT_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(handle);
    };
  }, [phase, session, refreshStatus]);

  /* -------------------------------------------------------- expiry ticking */

  useEffect(() => {
    if (phase !== 'ready' || !session) return;

    const update = () => {
      const left = session.expiresAt - Date.now();
      if (left <= 0) {
        endVisit();
        return;
      }
      setMsLeft(left);
    };

    update();
    const handle = window.setInterval(update, STATUS_REFRESH_MS);
    return () => window.clearInterval(handle);
  }, [phase, session, endVisit]);

  /* --------------------------------------------------------------- search */

  useEffect(() => {
    if (phase !== 'ready' || !session) return;

    const trimmed = query.trim();
    if (trimmed.length < MIN_QUERY_LENGTH) {
      // Bump the generation so an in-flight response for a longer query cannot
      // land on a now-cleared list.
      searchGeneration.current += 1;
      setResults([]);
      setHasSearched(false);
      setSearching(false);
      return;
    }

    setSearching(true);
    const generation = ++searchGeneration.current;

    const handle = window.setTimeout(() => {
      void (async () => {
        try {
          const { results: found, sources: nextSources } = await searchMedia(
            session.token,
            trimmed,
            { karaoke: effectiveKaraoke, youtube: effectiveYouTube }
          );
          if (searchGeneration.current !== generation) return;
          setResults(found);
          setHasSearched(true);
          // The venue can change a switch mid-session, so adopt whatever the
          // server reports and let the chips follow it.
          applySources(nextSources);
        } catch (error) {
          if (searchGeneration.current !== generation) return;
          setResults([]);
          setHasSearched(false);
          if (error instanceof GuestError && error.code === 'session_expired') {
            void refreshStatus(session.token);
            return;
          }
          if (error instanceof GuestError) showToast(guestErrorMessage(error));
        } finally {
          if (searchGeneration.current === generation) setSearching(false);
        }
      })();
    }, SEARCH_DEBOUNCE_MS);

    return () => window.clearTimeout(handle);
  }, [query, effectiveKaraoke, effectiveYouTube, phase, session, refreshStatus, showToast, applySources]);

  /* -------------------------------------------------------- keyboard inset */

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;

    const apply = () => {
      // Padding the scroll container by the overlap keeps the focused field
      // visible on both iOS and Android without scrolling the whole page.
      const overlap = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
      setKeyboardInset(overlap);
    };

    apply();
    viewport.addEventListener('resize', apply);
    viewport.addEventListener('scroll', apply);
    return () => {
      viewport.removeEventListener('resize', apply);
      viewport.removeEventListener('scroll', apply);
    };
  }, []);

  /* ------------------------------------------------------------- toast ttl */

  useEffect(() => {
    if (!toast) return;
    const handle = window.setTimeout(() => setToast(null), TOAST_MS);
    return () => window.clearTimeout(handle);
  }, [toast]);

  /* --------------------------------------------------------------- request */

  const handleAdd = useCallback(
    async (result: GuestSearchResult) => {
      if (!session || pendingId) return;

      setPendingId(result.id);
      try {
        const { position } = await requestSong(session.token, result);
        setActive({
          title: result.title,
          artist: result.artist,
          position,
          queue_type: null,
        });
        // Optimistic so the button disables immediately; refreshStatus below
        // replaces this with the server's authoritative count.
        setActiveCount((count) => count + 1);
        showToast(
          typeof position === 'number' && position >= 0
            ? `Added — you're #${position + 1} in line`
            : 'Added to the queue',
          'info'
        );
        // Re-read rather than guessing: the server owns queue state.
        void refreshStatus(session.token);
      } catch (error) {
        if (!(error instanceof GuestError)) {
          showToast('Could not add that song — please try again');
          return;
        }

        if (error.code === 'request_already_active') {
          if (error.active) setActive(error.active);
          // The cap was reached server-side; resync so the count matches.
          void refreshStatus(session.token);
        }
        if (error.code === 'session_expired') {
          void refreshStatus(session.token);
        }
        if (error.code === 'feature_disabled') {
          setPhase('unavailable');
        }
        showToast(guestErrorMessage(error));
      } finally {
        setPendingId(null);
      }
    },
    [pendingId, refreshStatus, session, showToast]
  );

  /* ----------------------------------------------------------------- views */

  if (phase === 'booting') {
    return (
      <Shell>
        <div className="flex flex-1 flex-col items-center justify-center gap-5">
          <VenueMark />
          <div className="flex items-center gap-3 text-white/50">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/25 border-t-amber-400" />
            <span className="text-[15px]">Starting your session…</span>
          </div>
        </div>
      </Shell>
    );
  }

  if (phase === 'needs-venue' || phase === 'expired') {
    return (
      <Shell>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-8 text-center">
          <VenueMark />
          <span className="flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-400/15 text-amber-300">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-8 w-8">
              <rect x="3" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="3" width="7" height="7" rx="1.5" />
              <rect x="3" y="14" width="7" height="7" rx="1.5" />
              <path d="M14 14h3v3h-3zM20 20h1M17 21h4" />
            </svg>
          </span>
          <h1 className="text-[22px] font-bold leading-tight text-white">
            {phase === 'expired' ? 'Your session has ended' : 'Scan to request a song'}
          </h1>
          <p className="max-w-xs text-[15px] leading-relaxed text-white/55">
            {phase === 'expired'
              ? 'Scan the QR code at the venue again to start a new session.'
              : 'Point your camera at the QR code on the table or at the bar. You can then search the song library and add one song to the queue.'}
          </p>
          <button
            type="button"
            onClick={() => {
              setPhase('booting');
              void establish();
            }}
            className="mt-2 h-12 rounded-xl bg-amber-400 px-6 text-[15px] font-bold text-black transition active:scale-95"
          >
            Try again
          </button>
        </div>
      </Shell>
    );
  }

  if (phase === 'unavailable') {
    return (
      <Shell>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
          <VenueMark />
          <span className="text-4xl">🎵</span>
          <h1 className="text-[20px] font-bold text-white">Song requests are closed</h1>
          <p className="max-w-xs text-[15px] leading-relaxed text-white/55">
            Guest requests are not available at this venue right now. Please ask a member of staff.
          </p>
        </div>
      </Shell>
    );
  }

  const atRequestLimit = activeCount >= maxActive;
  const canAdd = !atRequestLimit && pendingId === null;
  const belowMin = query.trim().length > 0 && query.trim().length < MIN_QUERY_LENGTH;
  const minutesLeft = Math.max(0, Math.ceil(msLeft / 60_000));

  return (
    <Shell>
      <header className="flex items-center justify-between px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <div className="min-w-0">
          <VenueMark />
          <h1 className="text-[17px] font-bold leading-tight text-white">Request a song</h1>
          <p className="text-[12px] leading-tight text-white/40">
            {minutesLeft > 0 ? `${minutesLeft} min left` : 'Session ending'}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {sources.karaoke && (
            <SourceChip
              label="Karaoke"
              on={includeKaraoke}
              onToggle={() => setIncludeKaraoke((value) => !value)}
            />
          )}
          {sources.youtube && (
            <SourceChip
              label="YouTube"
              on={includeYouTube}
              onToggle={() => setIncludeYouTube((value) => !value)}
            />
          )}
        </div>
      </header>

      <div className="px-4">
        <SearchInput ref={inputRef} value={query} onChange={setQuery} />
      </div>

      {queue.length > 0 && (
        <div className="px-4 pt-3">
          <QueueStrip queue={queue} />
        </div>
      )}

      <div
        className="mt-3 flex-1 overflow-y-auto overscroll-contain px-4"
        style={{ paddingBottom: `calc(1rem + ${keyboardInset}px)` }}
      >
        {searching && results.length === 0 && (
          <p className="py-8 text-center text-[13px] text-white/40">Searching…</p>
        )}

        {!searching && belowMin && (
          <p className="py-8 text-center text-[13px] text-white/40">
            Type at least {MIN_QUERY_LENGTH} letters
          </p>
        )}

        {!searching && !belowMin && hasSearched && results.length === 0 && (
          <p className="py-8 text-center text-[13px] text-white/40">
            No songs found for “{query.trim()}”
          </p>
        )}

        {!belowMin && !hasSearched && results.length === 0 && !searching && (
          <p className="py-8 text-center text-[13px] text-white/40">
            Search by song or artist, then tap Add.
          </p>
        )}

        {results.length > 0 && (
          <ul className="space-y-2">
            {results.map((result) => (
              <ResultRow
                key={result.id}
                result={result}
                disabled={!canAdd}
                submitting={pendingId === result.id}
                onAdd={handleAdd}
              />
            ))}
          </ul>
        )}
      </div>

      <div className="relative">
        {toast && (
          <div className="pointer-events-none absolute inset-x-0 bottom-full">
            <Toast
              message={toast.message}
              tone={toast.tone}
              onDismiss={() => setToast(null)}
            />
          </div>
        )}
        {active ? (
          <ActiveRequestBar active={active} count={activeCount} maxActive={maxActive} />
        ) : (
          <div className="pb-[max(0.75rem,env(safe-area-inset-bottom))]" />
        )}
      </div>
    </Shell>
  );
}

/** Venue wordmark. Decorative branding, so it never needs to be announced. */
function VenueMark() {
  return (
    <p
      aria-hidden="true"
      className="text-[11px] font-semibold uppercase tracking-[0.22em] text-amber-300/80"
    >
      {VENUE_NAME}
    </p>
  );
}

/**
 * Source switch. Reads as ON when the source is included, so a guest can tell
 * at a glance whether karaoke or YouTube results are part of their search.
 * Only rendered for sources the venue has left enabled.
 */
function SourceChip({
  label,
  on,
  onToggle,
}: {
  label: string;
  on: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={on}
      aria-label={`${label} results: ${on ? 'on' : 'off'}`}
      className={`h-9 rounded-full px-3 text-[12px] font-bold uppercase tracking-wide transition ${
        on ? 'bg-amber-400 text-black' : 'bg-white/10 text-white/60'
      }`}
    >
      {label}
    </button>
  );
}

/** Full-height, phone-first frame with its own scroll context. */
function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="relative flex h-[100dvh] w-full flex-col overflow-hidden bg-[#0a0a0a] text-white">
      {/* Venue branding: the same neon Obie artwork the kiosk loops, held back
          behind a scrim so the search UI keeps its contrast. Decorative only,
          so it stays out of the accessibility tree and never eats a tap. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-cover bg-center"
        style={{ backgroundImage: "url('/assets/background/Obie_NEON2.png')" }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/75 via-black/70 to-black/85"
      />
      {/* z-10 keeps the real UI above the absolutely positioned backdrop. */}
      <div className="relative z-10 flex min-h-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
