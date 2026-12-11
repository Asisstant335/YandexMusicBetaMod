import { onYandexApiResponse } from "~/mod/features/utils/utils";

const LRCLIB_URL = "https://lrclib.net";
const LRCLIB_USER_AGENT = "YandexMusicBetaMod/3.0.0 (https://github.com/Asisstant335/YandexMusicBetaMod)";
const REQUEST_TIMEOUT_MS = 8_000;
const REQUEST_DELAY_MS = 250;
const CACHE_TTL_MS = 5 * 60 * 1_000;
const ERROR_CACHE_TTL_MS = 30 * 1_000;
const MAX_TRACKS_PER_RESPONSE = 8;
const MAX_CACHED_BLOBS = 20;

type Track = {
  id?: string | number;
  realId?: string | number;
  title: string;
  artists: Array<{ name: string }>;
  albumName?: string;
  duration?: number;
};

type Lyrics = {
  plain: string;
  synced: string | null;
};

type LyricsCacheEntry = {
  value: Lyrics | null;
  expiresAt: number;
};

type LrclibResponse = {
  duration: number;
  plainLyrics: string | null;
  syncedLyrics: string | null;
};

type YandexApiResponse = {
  url: string;
  data: any;
};

const lyricsCache = new Map<string, LyricsCacheEntry>();
const inFlightRequests = new Map<string, Promise<Lyrics | null>>();
const trackCache = new Map<string, Track>();
const blobCache = new Map<string, string>();
let requestQueue: Promise<void> = Promise.resolve();
let initialized = false;

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function trackKey(track: Pick<Track, "title" | "artists">): string {
  return `${normalize(track.title)}|${track.artists.map((artist) => normalize(artist.name)).join(",")}`;
}

function trackIdKeys(track: Track): string[] {
  return [track.id, track.realId]
    .filter((id): id is string | number => id !== undefined && id !== null)
    .map(String)
    .flatMap((id) => [id, id.split(":").pop()!]);
}

function trackFromObject(value: any): Track | null {
  if (!value || typeof value !== "object" || typeof value.title !== "string") return null;

  const rawArtists = Array.isArray(value.artists)
    ? value.artists
        .map((artist: any) => (typeof artist === "string" ? artist : artist?.name))
        .filter((name: unknown): name is string => typeof name === "string" && name.trim().length > 0)
        .map((name: string) => ({ name }))
    : typeof value.artist === "string"
      ? [{ name: value.artist }]
      : [];

  if (rawArtists.length === 0) return null;

  const durationMs = Number(value.durationMs ?? 0);
  const durationSeconds = Number(value.duration ?? 0);
  const duration =
    durationMs > 0 ? Math.round(durationMs / 1_000) : durationSeconds > 0 ? Math.round(durationSeconds) : undefined;

  return {
    id: value.id,
    realId: value.realId,
    title: value.title,
    artists: rawArtists,
    albumName: value.albums?.[0]?.title || value.album?.title || value.albumName,
    duration,
  };
}

function walk(value: unknown, callback: (node: Record<string, any>) => void): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item) => walk(item, callback));
    return;
  }

  const node = value as Record<string, any>;
  callback(node);
  Object.values(node).forEach((child) => walk(child, callback));
}

function currentTrack(): Track | null {
  const metadata = navigator.mediaSession?.metadata;
  if (!metadata?.title || !metadata.artist) return null;

  return {
    title: metadata.title,
    artists: [{ name: metadata.artist }],
    albumName: metadata.album || undefined,
  };
}

function rememberTrack(track: Track): void {
  for (const id of trackIdKeys(track)) trackCache.set(id, track);
  trackCache.set(trackKey(track), track);
}

function findTrack(url: string): Track | null {
  const id = extractTrackId(url);
  if (id) {
    const cached = trackCache.get(id) || trackCache.get(id.split(":").pop()!);
    if (cached) return cached;
  }

  return currentTrack();
}

function patchLyricsAvailability(node: Record<string, any>, lyrics: Lyrics | null): void {
  if (!lyrics) {
    node.lyricsAvailable = false;
    node.isSyncLyricsAvailable = false;
    return;
  }

  node.lyricsAvailable = Boolean(lyrics.plain);
  node.isSyncLyricsAvailable = Boolean(lyrics.synced);
  node.lyricsInfo = {
    ...(node.lyricsInfo && typeof node.lyricsInfo === "object" ? node.lyricsInfo : {}),
    hasAvailableTextLyrics: Boolean(lyrics.plain),
    hasAvailableSyncLyrics: Boolean(lyrics.synced),
  };
}

function extractTrackId(url: string): string | null {
  try {
    const match = new URL(url).pathname.match(/\/tracks\/([^/]+)\/lyrics$/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function requestedFormat(url: string): "TEXT" | "LRC" | null {
  try {
    const format = new URL(url).searchParams.get("format")?.toUpperCase() ?? "TEXT";
    return format === "TEXT" || format === "LRC" ? format : null;
  } catch {
    return null;
  }
}

function stripTimecodes(text: string): string {
  return text.replace(/\[\d{2}:\d{2}(?:\.\d{2,3})?\]\s?/g, "").trim();
}

function getBlobUrl(text: string, key: string): string {
  const cached = blobCache.get(key);
  if (cached) return cached;

  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  blobCache.set(key, url);

  while (blobCache.size > MAX_CACHED_BLOBS) {
    const oldestKey = blobCache.keys().next().value;
    if (!oldestKey) break;
    const oldestUrl = blobCache.get(oldestKey);
    if (oldestUrl) URL.revokeObjectURL(oldestUrl);
    blobCache.delete(oldestKey);
  }

  return url;
}

async function fetchLrclib(track: Track): Promise<Lyrics | null> {
  const key = `${trackKey(track)}|${track.albumName ?? ""}|${track.duration ?? ""}`;
  const cached = lyricsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const pending = inFlightRequests.get(key);
  if (pending) return pending;

  const execute = async (): Promise<Lyrics | null> => {
    const params = new URLSearchParams({
      track_name: track.title,
      artist_name: track.artists.map((artist) => artist.name).join(", "),
    });
    if (track.albumName) params.set("album_name", track.albumName);
    if (track.duration && track.duration <= 3_600) params.set("duration", String(track.duration));

    const request = async <T>(endpoint: string): Promise<T | null> => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const response = await fetch(`${LRCLIB_URL}${endpoint}`, {
          headers: {
            Accept: "application/json",
            "X-User-Agent": LRCLIB_USER_AGENT,
          },
          signal: controller.signal,
        });

        if (!response.ok) return null;
        return (await response.json()) as T;
      } finally {
        clearTimeout(timeoutId);
      }
    };

    try {
      let data = await request<LrclibResponse>(`/api/get?${params}`);

      if (!data) {
        const searchParams = new URLSearchParams({
          track_name: track.title,
          artist_name: track.artists.map((artist) => artist.name).join(", "),
        });
        const candidates = await request<LrclibResponse[]>(`/api/search?${searchParams}`);

        data =
          candidates
            ?.slice()
            .sort((left, right) => {
              if (!track.duration) return 0;
              return Math.abs(left.duration - track.duration) - Math.abs(right.duration - track.duration);
            })[0] ?? null;
      }

      if (!data) return null;
      const synced = data.syncedLyrics?.trim() || null;
      const plain = data.plainLyrics?.trim() || (synced ? stripTimecodes(synced) : "");
      return plain || synced ? { plain, synced } : null;
    } catch (error) {
      console.warn("[Lyrics] LRCLIB request failed", error);
      return null;
    }
  };

  const result = requestQueue.then(execute, execute);
  inFlightRequests.set(key, result);
  requestQueue = result.then(
    () => wait(REQUEST_DELAY_MS),
    () => wait(REQUEST_DELAY_MS),
  );

  try {
    const lyrics = await result;
    lyricsCache.set(key, {
      value: lyrics,
      expiresAt: Date.now() + (lyrics ? CACHE_TTL_MS : ERROR_CACHE_TTL_MS),
    });
    return lyrics;
  } finally {
    inFlightRequests.delete(key);
  }
}

async function patchTrackResponse(data: any): Promise<any> {
  const candidates: Array<{ node: Record<string, any>; track: Track }> = [];
  const seen = new Set<string>();
  const preferred = currentTrack();

  walk(data, (node) => {
    const track = trackFromObject(node);
    if (!track) return;

    rememberTrack(track);
    const key = trackKey(track);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ node, track });
  });

  candidates.sort((left, right) => {
    if (!preferred) return 0;
    return Number(trackKey(right.track) === trackKey(preferred)) - Number(trackKey(left.track) === trackKey(preferred));
  });

  for (const candidate of candidates.slice(0, MAX_TRACKS_PER_RESPONSE)) {
    const lyrics = await fetchLrclib(candidate.track);
    patchLyricsAvailability(candidate.node, lyrics);
  }

  return data;
}

function lyricsResponse(trackId: string, format: "TEXT" | "LRC", text: string) {
  return {
    downloadUrl: getBlobUrl(text, `${trackId}:${format}`),
    lyricId: Number.parseInt(trackId, 10) || 0,
    externalLyricId: format,
    major: {
      id: 1,
      name: "lrclib.net",
      prettyName: "LRCLIB",
    },
    writers: [],
  };
}

async function replaceLyricsResponse(url: string, originalResponse: any): Promise<any> {
  const trackId = extractTrackId(url);
  const format = requestedFormat(url);
  if (!trackId || !format) return originalResponse;

  const track = findTrack(url);
  if (!track) return originalResponse;

  const lyrics = await fetchLrclib(track);
  if (!lyrics) return originalResponse;

  const text = format === "LRC" ? lyrics.synced || lyrics.plain : lyrics.plain;
  return lyricsResponse(trackId, format, text);
}

export function initLyrics(): void {
  if (initialized) return;
  initialized = true;

  onYandexApiResponse("/lyrics", async ({ url, data }: YandexApiResponse) => replaceLyricsResponse(url, data));
  onYandexApiResponse("api.music.yandex.net", async ({ url, data }: YandexApiResponse) => {
    if (url.includes("/lyrics")) return data;
    return patchTrackResponse(data);
  });
}
