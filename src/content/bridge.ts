/**
 * Runs in the page's MAIN world (see manifest.json). Content scripts in the
 * isolated world cannot read YouTube's page globals or call methods on the
 * player element, so this bridge exposes only the small metadata subset Cohen
 * needs when the isolated script asks for it.
 *
 * This script must not import anything that depends on chrome.* APIs.
 */

interface PlayerInfo {
  videoId: string | null;
  title: string | null;
  channelId: string | null;
  channelName: string | null;
  description: string | null;
  lengthSeconds: number | null;
  keywords: string[];
  category: string | null;
  publishDate: string | null;
  viewCount: number | null;
}

const REQUEST_EVENT = 'cohen:player-info-request';
const RESPONSE_EVENT = 'cohen:player-info-response';

window.addEventListener(REQUEST_EVENT, (event) => {
  const requestId = (event as CustomEvent<{ requestId?: string }>).detail?.requestId;
  if (!requestId) return;
  let info: PlayerInfo | null = null;
  try {
    info = readPlayerInfo();
  } catch {
    info = null;
  }
  window.dispatchEvent(new CustomEvent(RESPONSE_EVENT, { detail: { requestId, info } }));
});

function readPlayerInfo(): PlayerInfo | null {
  const response = readPlayerResponse();
  if (!response) return null;

  const details = (response.videoDetails ?? {}) as Record<string, unknown>;
  const micro = (response.microformat?.playerMicroformatRenderer ?? {}) as Record<string, unknown>;

  return {
    videoId: stringOrNull(details.videoId) ?? stringOrNull(micro.videoId),
    title: stringOrNull(details.title) ?? simpleText(micro.title),
    channelId: stringOrNull(details.channelId) ?? stringOrNull(micro.externalChannelId),
    channelName: stringOrNull(details.author) ?? stringOrNull(micro.ownerChannelName),
    description: stringOrNull(details.shortDescription) ?? simpleText(micro.description),
    lengthSeconds: numberOrNull(details.lengthSeconds),
    keywords: Array.isArray(details.keywords)
      ? details.keywords.filter((k): k is string => typeof k === 'string').slice(0, 40)
      : [],
    category: stringOrNull(micro.category),
    publishDate: stringOrNull(micro.publishDate),
    viewCount: numberOrNull(details.viewCount),
  };
}

function readPlayerResponse(): Record<string, any> | null {
  type PlayerElement = HTMLElement & {
    getPlayerResponse?: () => Record<string, any>;
    playerApi?: { getPlayerResponse?: () => Record<string, any> };
  };
  const players = [
    document.getElementById('movie_player'),
    document.querySelector('ytmusic-player'),
    document.getElementById('player'),
  ] as Array<PlayerElement | null>;
  for (const player of players) {
    try {
      // YouTube uses `getPlayerResponse` on #movie_player; YouTube Music
      // exposes it on `ytmusic-player`, sometimes via `playerApi`.
      const current = player?.getPlayerResponse?.() ?? player?.playerApi?.getPlayerResponse?.();
      if (current?.videoDetails) return current;
    } catch {
      // The player is not ready; try the next candidate.
    }
  }

  const globals = window as unknown as {
    ytInitialPlayerResponse?: Record<string, any>;
    ytplayer?: { config?: { args?: { player_response?: string } } };
  };
  if (globals.ytInitialPlayerResponse?.videoDetails) return globals.ytInitialPlayerResponse;

  const raw = globals.ytplayer?.config?.args?.player_response;
  if (raw) {
    try {
      return JSON.parse(raw) as Record<string, any>;
    } catch {
      // Ignore malformed player config.
    }
  }
  return null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function numberOrNull(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function simpleText(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { simpleText?: unknown; runs?: Array<{ text?: string }> };
  if (typeof v.simpleText === 'string') return v.simpleText;
  if (Array.isArray(v.runs)) return v.runs.map((r) => r.text ?? '').join('') || null;
  return null;
}
