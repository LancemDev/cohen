import { collectMetadataEvidence } from '../signals/metadata';
import { hasStrongAiDisclosure } from '../signals/verdict';
import type { Settings, TrackMetadata } from '../utils/types';

/**
 * Cheap, local pre-screening for lists (search results, playlist panel, home
 * shelves). It never calls the model: it only hides cards that explicitly
 * disclose AI music or come from an obvious AI-music channel. This is the
 * Unhook-style "remove before playback" layer that keeps obvious AI tracks out
 * of the queue and search results in the first place.
 */

const CARD_SELECTOR = [
  'ytd-video-renderer',
  'ytd-compact-video-renderer',
  'ytd-grid-video-renderer',
  'ytd-rich-item-renderer',
  'ytd-playlist-panel-video-renderer',
  'ytd-reel-item-renderer',
].join(',');

const MUSIC_CONTEXT =
  /\b(music|song|songs|track|tracks|audio|cover|covers|remix|lyrics|album|single|beat|instrumental|singer|vocals?)\b/i;

const AI_TOOL = /\b(suno|udio|riffusion|boombot|aiva|soundraw|mubert)\b/i;
const AI_CHANNEL = /\b(ai\s*music|ai\s*songs|ai\s*covers?|suno|udio|synthetic\s*music)\b/i;
const EDITORIAL_CONTEXT =
  /\b(explained|documentary|tutorial|how\s+to|review|news|breakdown|behind\s+the\s+scenes|interview|podcast)\b/i;

let observer: MutationObserver | null = null;
let debounceTimer: number | null = null;
let readSettings: () => Settings | null = () => null;

export function startListScreening(getSettings: () => Settings | null): void {
  readSettings = getSettings;
  if (observer) return;
  observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  schedule();
}

export function stopListScreening(): void {
  observer?.disconnect();
  observer = null;
  if (debounceTimer !== null) clearTimeout(debounceTimer);
  debounceTimer = null;
  restoreAll();
}

export function scanListsNow(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  scan();
}

function schedule(): void {
  if (debounceTimer !== null) return;
  debounceTimer = window.setTimeout(() => {
    debounceTimer = null;
    scan();
  }, 250);
}

function scan(): void {
  const settings = readSettings();
  if (!settings?.enabled || !settings.screenLists) {
    restoreAll();
    return;
  }

  document.querySelectorAll<HTMLElement>(CARD_SELECTOR).forEach(screenCard);
}

function screenCard(card: HTMLElement): void {
  const title = cardText(card, '#video-title, a#video-title, #video-title-link, h3 a, .yt-lockup-metadata-view-model__title');
  if (!title) return;

  const channel = cardText(
    card,
    'ytd-channel-name #text, #channel-name #text, .yt-content-metadata-view-model__metadata-row, .ytd-channel-name',
  );
  const description = cardText(card, '#description-text, .metadata-snippet-text, #description');
  const href =
    card.querySelector<HTMLAnchorElement>('a#video-title, a#video-title-link, a[href*="/watch"], a[href*="/shorts/"]')
      ?.href ?? '';
  const videoId = parseVideoId(href);
  if (!videoId) return;

  const signature = `${videoId}|${title}|${channel}`;
  if (card.dataset.cohenSignature === signature) return;
  card.dataset.cohenSignature = signature;

  const metadata: TrackMetadata = {
    videoId,
    title,
    channelName: channel,
    channelId: '',
    channelUrl: '',
    description,
    durationSeconds: null,
    watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
    keywords: [],
    isMusicCategory: null,
    capturedAt: Date.now(),
  };

  const evidence = collectMetadataEvidence(metadata);
  const strong = hasStrongAiDisclosure(evidence);
  const blob = `${title} ${channel} ${description}`;
  const musicContext = MUSIC_CONTEXT.test(blob);
  const toolInTitle = AI_TOOL.test(title);
  const aiChannel = AI_CHANNEL.test(channel);

  const shouldHide =
    !EDITORIAL_CONTEXT.test(title) &&
    ((strong && musicContext) ||
      (toolInTitle && (musicContext || aiChannel)) ||
      (aiChannel && musicContext));

  if (shouldHide) hideCard(card, evidence);
  else restoreCard(card);
}

function hideCard(card: HTMLElement, evidence: ReturnType<typeof collectMetadataEvidence>): void {
  if (!card.dataset.cohenHidden) {
    card.dataset.cohenOriginalTitle = card.title;
    card.dataset.cohenHidden = 'true';
    card.style.display = 'none';
    card.setAttribute('aria-hidden', 'true');
    const reason = evidence.find((e) => e.weight > 0)?.detail ?? 'explicit AI music';
    card.title = `Cohen hid this: ${reason}`;
  }
}

function restoreCard(card: HTMLElement): void {
  if (!card.dataset.cohenHidden) return;
  card.style.display = '';
  card.removeAttribute('aria-hidden');
  card.title = card.dataset.cohenOriginalTitle ?? '';
  delete card.dataset.cohenOriginalTitle;
  delete card.dataset.cohenHidden;
}

function restoreAll(): void {
  document.querySelectorAll<HTMLElement>('[data-cohen-hidden]').forEach(restoreCard);
}

function cardText(card: HTMLElement, selector: string): string {
  return card.querySelector(selector)?.textContent?.trim() ?? '';
}

function parseVideoId(href: string): string | null {
  try {
    const url = new URL(href, location.origin);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    if (url.pathname.startsWith('/shorts/')) return url.pathname.split('/')[2] || null;
  } catch {
    // Ignore malformed hrefs.
  }
  return null;
}
