// Cloudflare-first search merging for guest mode.
//
// Requirement: the venue's own library (Cloudflare/R2) always comes first, and
// a YouTube result the library already covers is dropped, so a guest never sees
// the same song twice with the library copy buried underneath.
//
// Dedup is deliberately biased towards merging, because the failure modes are
// not symmetric:
//   * missing a duplicate shows the guest the same song twice (the bug);
//   * merging too eagerly hides one YouTube row, but the song is still
//     requestable from the library row that survived.
//
// Two rules, strongest first:
//   1. ID match — a library row carries the same `youtube_id` as the video.
//      Definitive: 5541 of 8354 library rows have one.
//   2. Signature match — the title signatures are equal AND the artists look
//      compatible. Catches re-uploads and lyric videos the library holds under
//      a different video id.
//
// The signature strips the noise that differs between sources ("(Official
// Video)", "[HD]", "Artist - " prefixes) but PRESERVES rendition markers
// (karaoke, live, remix, instrumental, ...) so a karaoke rendition is never
// mistaken for a duplicate of the original recording.

export type SearchSource = 'cloudflare' | 'youtube';

/** The single row shape both sources are mapped into before merging. */
export interface SearchResult {
  /** Stable client-side key. */
  id: string;
  source: SearchSource;
  /** Exactly what the client sends back when requesting this row. */
  source_id: string;
  source_type: SearchSource;
  title: string;
  artist: string | null;
  duration: number | null;
  thumbnail: string | null;
  url: string;
  public_url: string | null;
  is_karaoke: boolean;
  /** Library rows only: the YouTube video this file was imported from. */
  youtube_id?: string | null;
}

/** Format/quality words that carry no identity. */
const NOISE_WORDS = new Set([
  'official',
  'video',
  'audio',
  'music',
  'lyric',
  'lyrics',
  'hd',
  'hq',
  'uhd',
  '4k',
  '8k',
  'hdr',
  'remaster',
  'remastered',
  'visualizer',
  'visualiser',
  'mv',
  // "version" is only noise so that "Song Karaoke Version" and "Song
  // (Karaoke)" converge; it never carries identity on its own.
  'version',
]);

/** Words that mark a genuinely different recording, so they are kept. */
const RENDITION_WORDS = new Set([
  'karaoke',
  'instrumental',
  'unplugged',
  'acoustic',
  'live',
  'remix',
  'cover',
  'duet',
  'demo',
  'tribute',
]);

const BRACKETED = /[([][^)\]]*[)\]]/g;

function normaliseTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(Boolean);
}

/**
 * Identity of a title, ignoring source-specific decoration.
 * Returns null when nothing identifiable is left, which callers treat as
 * "cannot compare" rather than "matches everything".
 */
export function titleSignature(title: string | null | undefined): string | null {
  const raw = String(title ?? '');
  if (!raw.trim()) return null;

  const renditions: string[] = [];
  const stripped = raw.replace(BRACKETED, (segment) => {
    for (const token of normaliseTokens(segment)) {
      if (RENDITION_WORDS.has(token)) renditions.push(token);
    }
    return ' ';
  });

  // YouTube titles are usually "Artist - Song"; the library stores the song.
  const dash = stripped.indexOf(' - ');
  const withoutArtist = dash > 0 ? stripped.slice(dash + 3) : stripped;

  const words = normaliseTokens(withoutArtist).filter((word) => !NOISE_WORDS.has(word));
  if (!words.length) return null;

  return [...words, ...[...new Set(renditions)].sort()].join(' ');
}

interface ArtistKey {
  tokens: string[];
  joined: string;
}

function artistKey(artist: string | null | undefined): ArtistKey {
  const tokens = normaliseTokens(String(artist ?? ''));
  return { tokens, joined: tokens.join('') };
}

/**
 * Whether two artist strings can plausibly be the same act. YouTube reports
 * channels ("AdeleVEVO", "Adele - Topic") where the library stores "Adele", so
 * a containment check on the joined form matters as much as token equality.
 */
export function artistsCompatible(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  const left = artistKey(a);
  const right = artistKey(b);
  // Unknown artist on either side: the titles already match exactly, so accept.
  if (!left.tokens.length || !right.tokens.length) return true;
  if (left.tokens.some((token) => right.tokens.includes(token))) return true;

  const [shorter, longer] =
    left.joined.length <= right.joined.length
      ? [left.joined, right.joined]
      : [right.joined, left.joined];
  return shorter.length >= 3 && longer.includes(shorter);
}

/** The video id behind a YouTube row, preferring the request key. */
function youtubeIdOf(row: SearchResult): string {
  const prefix = 'youtube:';
  return row.source_id.startsWith(prefix) ? row.source_id.slice(prefix.length) : row.id;
}

/**
 * Library rows first, then the YouTube rows the library does not already cover.
 * Both input arrays keep their own ordering.
 */
export function mergeSearchResults(
  library: SearchResult[],
  youtube: SearchResult[]
): SearchResult[] {
  const libraryIds = new Set<string>();
  const signatures = new Map<string, string[]>();

  for (const row of library) {
    if (row.youtube_id) libraryIds.add(row.youtube_id);
    const signature = titleSignature(row.title);
    if (signature) {
      const artists = signatures.get(signature) ?? [];
      artists.push(row.artist ?? '');
      signatures.set(signature, artists);
    }
  }

  const unique: SearchResult[] = [];
  for (const row of youtube) {
    if (libraryIds.has(youtubeIdOf(row))) continue;

    const signature = titleSignature(row.title);
    const covered =
      signature !== null &&
      (signatures.get(signature) ?? []).some((artist) => artistsCompatible(artist, row.artist));
    if (covered) continue;

    unique.push(row);
  }

  return [...library, ...unique];
}

/**
 * The same karaoke rule the SQL uses (case-insensitive "karaoke" in the title),
 * applied to YouTube rows so the guest's Karaoke switch means one thing across
 * both sources.
 */
export function looksLikeKaraoke(text: string | null | undefined): boolean {
  return /karaoke/i.test(String(text ?? ''));
}
