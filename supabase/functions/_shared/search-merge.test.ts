import { assertEquals } from 'jsr:@std/assert@1';
import {
  artistsCompatible,
  looksLikeKaraoke,
  mergeSearchResults,
  titleSignature,
  type SearchResult,
} from './search-merge.ts';

function library(over: Partial<SearchResult> = {}): SearchResult {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    source: 'cloudflare',
    source_id: 'https://r2.example/song.mp4',
    source_type: 'cloudflare',
    title: 'Song',
    artist: 'Adele',
    duration: 200,
    thumbnail: null,
    url: 'https://r2.example/song.mp4',
    public_url: 'https://r2.example/song.mp4',
    is_karaoke: false,
    youtube_id: null,
    ...over,
  };
}

function youtube(over: Partial<SearchResult> = {}): SearchResult {
  return {
    id: 'youtube:abc123',
    source: 'youtube',
    source_id: 'youtube:abc123',
    source_type: 'youtube',
    title: 'Song',
    artist: 'Adele',
    duration: 200,
    thumbnail: null,
    url: 'https://www.youtube.com/watch?v=abc123',
    public_url: null,
    is_karaoke: false,
    ...over,
  };
}

Deno.test('library results always come before YouTube results', () => {
  const merged = mergeSearchResults(
    [library({ title: 'Zebra' })],
    [youtube({ title: 'Aardvark' })]
  );
  assertEquals(
    merged.map((row) => row.source),
    ['cloudflare', 'youtube']
  );
});

Deno.test('a YouTube video already in the library by id is dropped', () => {
  const merged = mergeSearchResults(
    [library({ youtube_id: 'abc123' })],
    [youtube({ id: 'youtube:abc123', source_id: 'youtube:abc123' })]
  );
  assertEquals(merged.length, 1);
  assertEquals(merged[0].source, 'cloudflare');
});

Deno.test('an unrelated YouTube video is kept', () => {
  const merged = mergeSearchResults(
    [library({ youtube_id: 'zzz999', title: 'Song' })],
    [youtube({ id: 'youtube:abc123', source_id: 'youtube:abc123', title: 'Someone Like You' })]
  );
  assertEquals(merged.length, 2);
});

Deno.test('a different video id is still merged when title and artist agree', () => {
  // A re-upload the library holds under a different id: rule 2 catches it.
  const merged = mergeSearchResults(
    [library({ youtube_id: 'zzz999' })],
    [youtube({ id: 'youtube:abc123', source_id: 'youtube:abc123' })]
  );
  assertEquals(merged.length, 1);
});

Deno.test('a re-upload is dropped when the title and artist agree', () => {
  const merged = mergeSearchResults(
    [library({ title: 'Rolling in the Deep', artist: 'Adele' })],
    [youtube({ title: 'Adele - Rolling in the Deep (Official Video)', artist: 'AdeleVEVO' })]
  );
  assertEquals(merged.length, 1);
});

Deno.test('the same title by a different artist is kept', () => {
  const merged = mergeSearchResults(
    [library({ title: 'Hello', artist: 'Adele' })],
    [youtube({ title: 'Hello', artist: 'Lionel Richie' })]
  );
  assertEquals(merged.length, 2);
});

Deno.test('a karaoke rendition is not treated as a duplicate of the original', () => {
  const merged = mergeSearchResults(
    [library({ title: 'Yesterday', artist: 'The Beatles' })],
    [youtube({ title: 'Yesterday (Karaoke Version)', artist: 'The Karaoke Channel' })]
  );
  assertEquals(merged.length, 2);
});

Deno.test('bracketed and unbracketed karaoke titles converge', () => {
  assertEquals(titleSignature('Song (Karaoke)'), titleSignature('Song Karaoke Version'));
});

Deno.test('titleSignature strips artist prefixes and quality noise', () => {
  assertEquals(titleSignature('Artist - Song Name (Official Video) [HD]'), 'song name');
  assertEquals(titleSignature('  SONG   NAME  '), 'song name');
});

Deno.test('titleSignature keeps words that look like noise but carry identity', () => {
  assertEquals(titleSignature('New York State of Mind'), 'new york state of mind');
});

Deno.test('titleSignature returns null when nothing identifiable is left', () => {
  assertEquals(titleSignature('(Official Video)'), null);
  assertEquals(titleSignature(''), null);
  assertEquals(titleSignature(null), null);
});

Deno.test('artistsCompatible tolerates YouTube channel naming', () => {
  assertEquals(artistsCompatible('Adele', 'AdeleVEVO'), true);
  assertEquals(artistsCompatible('Adele', 'Adele - Topic'), true);
  assertEquals(artistsCompatible('Adele', 'Lionel Richie'), false);
  // Unknown artist on either side cannot disprove a match.
  assertEquals(artistsCompatible(null, 'Adele'), true);
  assertEquals(artistsCompatible('Adele', null), true);
});

Deno.test('looksLikeKaraoke mirrors the SQL rule', () => {
  assertEquals(looksLikeKaraoke('Song (Karaoke)'), true);
  assertEquals(looksLikeKaraoke('KARAOKE night'), true);
  assertEquals(looksLikeKaraoke('Song'), false);
  assertEquals(looksLikeKaraoke(null), false);
});
