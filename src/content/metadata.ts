import type { TrackMetadata } from '../utils/types';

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

const RESPONSE_EVENT = 'cohen:player-info-response';
const REQUEST_EVENT = 'cohen:player-info-request';
const IS_MUSIC_SITE = location.hostname === 'music.youtube.com';

const MUSIC_BAR_LINK_SELECTOR = [
  'ytmusic-player-bar .title a[href*="watch"]',
  'ytmusic-player-bar .song-info a[href*="watch"]',
  'ytmusic-player-bar a[href*="watch?v="]',
].join(', ');

const MUSIC_BAR_CHANNEL_SELECTOR = [
  'ytmusic-player-bar .byline a',
  'ytmusic-player-bar .subtitle a',
].join(', ');

let playerInfo: PlayerInfo | null = null;
let requestSequence = 0;
const pendingRequests = new Map<string, (info: PlayerInfo | null) => void>();

window.addEventListener(RESPONSE_EVENT, (event) => {
  const detail = (event as CustomEvent<{ requestId?: string; info?: PlayerInfo | null }>).detail;
  if (!detail) return;
  if (detail.info) playerInfo = detail.info;
  const resolve = detail.requestId ? pendingRequests.get(detail.requestId) : undefined;
  if (resolve) {
    pendingRequests.delete(detail.requestId as string);
    resolve(detail.info ?? null);
  }
});

/**
 * Ask the MAIN-world bridge for the player's current metadata. This is the only
 * reliable source for the full description, keywords, and category on modern
 * watch pages, where meta tags are often missing or stale.
 */
export function requestPlayerInfo(timeoutMs = 800): Promise<PlayerInfo | null> {
  const requestId = `${Date.now()}-${(requestSequence += 1)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      resolve(playerInfo);
    }, timeoutMs);
    pendingRequests.set(requestId, (info) => {
      clearTimeout(timer);
      resolve(info);
    });
    window.dispatchEvent(new CustomEvent(REQUEST_EVENT, { detail: { requestId } }));
  });
}

function currentPlayerInfo(videoId: string): PlayerInfo | null {
  return playerInfo?.videoId === videoId ? playerInfo : null;
}

export function getCurrentVideoId(): string | null {
  if (IS_MUSIC_SITE) {
    // On YouTube Music the URL can lag the player bar (home/search keep
    // playing, and autoplay advances songs without a full page navigation).
    // Prefer the currently playing track's own link.
    const barId = musicBarVideoId();
    if (barId) return barId;
  }
  return parseVideoId(location.href);
}

function musicBarVideoId(): string | null {
  const link = document.querySelector<HTMLAnchorElement>(MUSIC_BAR_LINK_SELECTOR);
  return link?.href ? parseVideoId(link.href) : null;
}

function musicBarText(selector: string): string {
  return document.querySelector(`ytmusic-player-bar ${selector}`)?.textContent?.trim() ?? '';
}

function parseVideoId(value: string): string | null {
  try {
    const url = new URL(value, location.origin);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    if (url.pathname.startsWith('/shorts/')) return url.pathname.split('/')[2] || null;
    return null;
  } catch {
    return null;
  }
}

function getCanonicalVideoId(): string | null {
  // YouTube keeps these in sync with the current watch page during SPA
  // navigation. Checking them prevents pairing a new URL with the previous
  // video's title/description while the watch page is still updating.
  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  const canonicalId = canonical?.href ? parseVideoId(canonical.href) : null;
  if (canonicalId) return canonicalId;

  const ogUrl = document.querySelector<HTMLMetaElement>('meta[property="og:url"]');
  return ogUrl?.content ? parseVideoId(ogUrl.content) : null;
}

function metadataMatchesCurrentPage(metadata: TrackMetadata): boolean {
  const urlVideoId = getCurrentVideoId();
  if (!urlVideoId || metadata.videoId !== urlVideoId) return false;

  if (IS_MUSIC_SITE) {
    // YouTube Music's canonical link is frequently absent or a frame behind
    // during SPA navigation; the player bar already tells us the current ID.
    return true;
  }

  const canonicalVideoId = getCanonicalVideoId();
  return !canonicalVideoId || canonicalVideoId === urlVideoId;
}

export function extractTrackMetadata(): TrackMetadata | null {
  const videoId = getCurrentVideoId();
  if (!videoId) return null;

  const player = currentPlayerInfo(videoId);

  // YouTube Music keeps the currently playing track in the player bar, which
  // updates during SPA navigation and autoplay. Read it before any stale
  // initial player response or generic meta tags.
  const musicTitle = musicBarText('.title') || musicBarText('yt-formatted-string.title');
  const title =
    player?.title ||
    musicTitle ||
    document.querySelector('h1.ytd-watch-metadata yt-formatted-string')?.textContent?.trim() ||
    document.querySelector('meta[name="title"]')?.getAttribute('content')?.trim() ||
    document.title.replace(/\s*-\s*YouTube(?:\s+Music)?$/, '').trim();

  const musicChannelLink = document.querySelector<HTMLAnchorElement>(MUSIC_BAR_CHANNEL_SELECTOR);
  const channelLink =
    musicChannelLink ||
    document.querySelector<HTMLAnchorElement>('ytd-channel-name a') ||
    document.querySelector<HTMLAnchorElement>('ytd-video-owner-renderer a.yt-simple-endpoint');
  const channelName =
    player?.channelName ||
    channelLink?.textContent?.trim() ||
    musicBarText('.byline') ||
    musicBarText('.subtitle') ||
    'Unknown channel';
  const channelUrl = channelLink?.href || '';
  const channelId = player?.channelId || extractChannelId(channelUrl);

  const description =
    player?.description ||
    document.querySelector('#description-inline-expander yt-formatted-string')?.textContent?.trim() ||
    document.querySelector('meta[name="description"]')?.getAttribute('content')?.trim() ||
    '';

  const keywordsMeta = document.querySelector('meta[name="keywords"]')?.getAttribute('content') || '';
  const keywords = player?.keywords?.length
    ? player.keywords.slice(0, 40)
    : keywordsMeta
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean)
        .slice(0, 20);

  const durationSeconds =
    player?.lengthSeconds ??
    parseDuration(document.querySelector('.ytp-time-duration')?.textContent?.trim() || '') ??
    parseMusicBarTime();

  const isMusicCategory = IS_MUSIC_SITE ? true : player?.category ? /music/i.test(player.category) : detectMusicCategory();

  return {
    videoId,
    title,
    channelName,
    channelId,
    channelUrl,
    description,
    durationSeconds,
    watchUrl: `${IS_MUSIC_SITE ? 'https://music.youtube.com' : 'https://www.youtube.com'}/watch?v=${videoId}`,
    keywords,
    isMusicCategory,
    capturedAt: Date.now(),
  };
}

function extractChannelId(url: string): string {
  try {
    const u = new URL(url, location.origin);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'channel' && parts[1]) return parts[1];
    if (parts[0]?.startsWith('@')) return parts[0];
    return parts[1] || parts[0] || '';
  } catch {
    return '';
  }
}

function parseMusicBarTime(): number | null {
  // YT Music shows "current / total" in the player bar; take the total.
  const time = musicBarText('.time-info') || musicBarText('.duration');
  const total = time.includes('/') ? time.split('/').pop()?.trim() : time;
  return total ? parseDuration(total) : null;
}

function parseDuration(text: string): number | null {
  if (!text) return null;
  const parts = text.split(':').map((p) => Number(p));
  if (parts.some((n) => Number.isNaN(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

function detectMusicCategory(): boolean | null {
  if (IS_MUSIC_SITE) return true;
  const category = document.querySelector('meta[itemprop="genre"]')?.getAttribute('content');
  if (category) return /music/i.test(category);
  const microformat = document.querySelector('script[type="application/ld+json"]')?.textContent;
  if (microformat && /"MusicVideoObject"|"MusicRecording"/.test(microformat)) return true;
  return null;
}

export function waitForMetadata(timeoutMs = 12000): Promise<TrackMetadata | null> {
  const start = Date.now();
  let lastPlayerRequest = 0;

  // Ask the bridge immediately; YouTube's player response arrives independently
  // of the DOM, so the best metadata can be ready before the h1 settles.
  void requestPlayerInfo(1000);
  lastPlayerRequest = Date.now();

  const existing = extractTrackMetadata();
  let matchedAt = isUsableMetadata(existing) && metadataMatchesCurrentPage(existing) ? Date.now() : null;
  const settleMs = 600;

  return new Promise((resolve) => {
    let finished = false;

    const finish = (metadata: TrackMetadata | null): void => {
      if (finished) return;
      finished = true;
      clearInterval(interval);
      clearTimeout(timer);
      resolve(metadata);
    };

    const check = (): void => {
      if (Date.now() - lastPlayerRequest > 1000 && !currentPlayerInfo(getCurrentVideoId() ?? '')) {
        lastPlayerRequest = Date.now();
        void requestPlayerInfo(800);
      }

      const metadata = extractTrackMetadata();
      const matches = isUsableMetadata(metadata) && metadataMatchesCurrentPage(metadata);
      if (matches && matchedAt === null) matchedAt = Date.now();

      if (matches && matchedAt !== null && Date.now() - matchedAt >= settleMs) {
        finish(metadata);
        return;
      }

      if (Date.now() - start > timeoutMs) {
        finish(matches ? metadata : null);
      }
    };

    const interval = setInterval(check, 250);
    const timer = setTimeout(() => {
      const metadata = extractTrackMetadata();
      finish(isUsableMetadata(metadata) && metadataMatchesCurrentPage(metadata) ? metadata : null);
    }, timeoutMs);

    check();
  });
}

function isUsableMetadata(metadata: TrackMetadata | null): metadata is TrackMetadata {
  if (!metadata?.title) return false;
  return !['YouTube', 'YouTube Music'].includes(metadata.title.trim());
}
