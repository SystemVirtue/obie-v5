// Persistence for guest mode.
//
// The device id is the only thing that must survive a session expiring: it is
// what enforces "one active request per device" across re-scans. Everything
// else is intentionally disposable.

const DEVICE_KEY = 'obie_guest_device_id';
const TOKEN_KEY = 'obie_guest_token';
const EXPIRES_KEY = 'obie_guest_expires';
const VENUE_KEY = 'obie_guest_venue';

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    // Private browsing or a locked-down webview.
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* ignore — guest mode degrades rather than breaks */
  }
}

function remove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/**
 * Stable per-device identifier. Generated once and kept forever, including
 * after the session expires, so a guest cannot clear their active request by
 * re-scanning.
 */
export function getDeviceId(): string {
  const existing = read(DEVICE_KEY);
  if (existing) return existing;

  const generated =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : // Fallback for older webviews without randomUUID.
        `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

  write(DEVICE_KEY, generated);
  return generated;
}

export interface StoredSession {
  token: string;
  expiresAt: number;
}

export function loadSession(): StoredSession | null {
  const token = read(TOKEN_KEY);
  const expiresRaw = read(EXPIRES_KEY);
  if (!token || !expiresRaw) return null;

  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    clearSession();
    return null;
  }

  return { token, expiresAt };
}

export function saveSession(token: string, expiresAt: number): void {
  write(TOKEN_KEY, token);
  write(EXPIRES_KEY, String(expiresAt));
}

/** Drop the session but keep the device id. */
export function clearSession(): void {
  remove(TOKEN_KEY);
  remove(EXPIRES_KEY);
}

/**
 * The venue token from the QR code. Cached so a page reload (or a guest
 * returning from another app) does not need a re-scan within the session.
 */
export function loadVenueToken(): string | null {
  return read(VENUE_KEY);
}

export function saveVenueToken(token: string): void {
  write(VENUE_KEY, token);
}

/**
 * Forgetting the venue token at session end is what actually enforces the
 * per-visit time limit: continuing requires being at the venue to scan again,
 * rather than silently starting a fresh 180 minutes from a cached token.
 */
export function clearVenueToken(): void {
  remove(VENUE_KEY);
}

/** Venue token from `?v=` on the URL, if present. */
export function venueTokenFromUrl(): string | null {
  try {
    const value = new URLSearchParams(window.location.search).get('v');
    return value ? value.trim() : null;
  } catch {
    return null;
  }
}
