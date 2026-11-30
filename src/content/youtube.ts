import { ensureBadge, removeBadge, setBadgeError, setBadgeHidden, setBadgeLoading, setBadgeVerdict } from './badge';
import { extractTrackMetadata, getCurrentVideoId, waitForMetadata } from './metadata';
import { probeAudio } from './probe';
import { scanListsNow, startListScreening } from './screener';
import { fingerprintMetadata } from '../signals/verdict';
import { log, setDebugLogging, withTimeout } from '../utils/core';
import type { BackgroundMessage, Settings, TrackMetadata, Verdict } from '../utils/types';

let currentVideoId: string | null = null;
let currentMetadata: TrackMetadata | null = null;
let currentVerdict: Verdict | null = null;
let settings: Settings | null = null;
let mutedByCohen = false;
let gateTimer: ReturnType<typeof setTimeout> | null = null;
let gateActive = false;
let navigationToken = 0;

/** How long we will hold the gate if classification never returns. */
const GATE_TIMEOUT_MS = 30000;

init().catch((err) => console.error('[cohen] init failed', err));

async function init(): Promise<void> {
  settings = await requestSettings();
  setDebugLogging(settings.debugLogging);
  log.debug('initialized');
  startListScreening(() => settings);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings?.newValue) {
      const previous = settings;
      settings = changes.settings.newValue as Settings;
      setDebugLogging(settings.debugLogging);
      scanListsNow();
      if (!previous?.enabled && settings.enabled) {
        currentVideoId = null;
        void onNavigation();
        return;
      }
      if (currentVerdict && settings) setBadgeVerdict(currentVerdict, settings);
      applyVerdictActions(currentVerdict);
      updateBadgeVisibility();
    }
  });

  document.addEventListener('yt-navigate-finish', () => void onNavigation());
  document.addEventListener('yt-page-data-updated', () => void onNavigation());
  window.addEventListener('popstate', () => void onNavigation());
  // YouTube Music advances songs (autoplay/queue) inside the SPA player without
  // always firing a full navigation event. The media element and the player bar
  // are the source of truth; react to those too.
  document.addEventListener('loadedmetadata', () => void onNavigation(), true);
  document.addEventListener('playing', () => void onNavigation(), true);
  // Safety net for YouTube Music's player-bar updates. `onNavigation` no-ops
  // when the current video ID has not changed, so polling is cheap.
  setInterval(() => {
    const videoId = getCurrentVideoId();
    if (videoId && videoId !== currentVideoId) void onNavigation();
  }, 1500);
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'COHEN_DEEP_SCAN') {
      if (!currentMetadata || !currentVideoId) {
        sendResponse({ ok: false, error: 'Track metadata is still loading. Try again in a moment.' });
        return false;
      }
      void runDeepScan();
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === 'COHEN_REFRESH') {
      currentVideoId = null;
      void onNavigation();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
  void onNavigation();
}

async function onNavigation(): Promise<void> {
  const videoId = getCurrentVideoId();
  scanListsNow();
  if (!videoId) {
    navigationToken += 1;
    currentVideoId = null;
    currentMetadata = null;
    currentVerdict = null;
    restoreMute();
    removeBadge();
    return;
  }
  if (videoId === currentVideoId) return;
  const token = ++navigationToken;
  currentVideoId = videoId;
  currentMetadata = null;
  currentVerdict = null;
  restoreMute();

  settings = settings ?? (await requestSettings());
  if (!settings.enabled) {
    removeBadge();
    return;
  }

  ensureBadge({
    onDeepScan: () => void runDeepScan(),
    onOverride: (label) => void overrideVerdict(label),
    onTrustChannel: () => void trustChannel(true),
    onBlockChannel: () => void trustChannel(false),
  });
  updateBadgeVisibility();

  // Gate-first: silence playback before metadata/model work finishes, so the
  // user never hears a track that later turns out to be AI. The gate is
  // released by the verdict (or by the timeout as a safety valve).
  beginPlaybackGate(settings);

  setBadgeLoading('Reading track metadata…');

  const metadata = await waitForMetadata(12000);
  if (token !== navigationToken) return;
  if (!metadata || metadata.videoId !== currentVideoId) {
    log.warn('metadata did not match current video', videoId, metadata?.videoId ?? 'none', metadata?.title ?? '');
    setBadgeError('Could not read matching video metadata. Refresh the page and try again.');
    releaseGate();
    return;
  }
  currentMetadata = metadata;

  // A fresh cache hit lets us release the gate immediately; do not spend time
  // (or audio) re-probing a track we already classified from identical metadata.
  try {
    const cached = await sendMessage<{ ok: boolean; verdict?: Verdict | null }>(
      { type: 'GET_VERDICT', videoId } as BackgroundMessage,
    );
    if (
      token === navigationToken &&
      metadata.videoId === currentVideoId &&
      cached?.verdict &&
      cached.verdict.metadataFingerprint === fingerprintMetadata(metadata)
    ) {
      currentVerdict = cached.verdict;
      if (settings) setBadgeVerdict(cached.verdict, settings);
      applyVerdictActions(cached.verdict);
      log.info('served cached verdict', videoId, cached.verdict.label, cached.verdict.source);
      return;
    }
  } catch {
    // Cache lookup is best-effort; continue with a fresh classification.
  }

  let audioFeatures: import('../utils/types').AudioFeatures | undefined;
  let audioBase64: string | undefined;
  let audioMimeType: string | undefined;

  // A silent sample runs while the gate holds playback. Ten seconds is the
  // minimum that reliably exposes synthetic vocals and timing; shorter clips
  // produce confident false "human" verdicts. The clip goes to Gemini for
  // audio classification, not just acoustic feature extraction.
  if (settings.probeAudio && isMusicLikely(metadata)) {
    setBadgeLoading('Listening for AI artifacts…');
    const probe = await probeAudio(10000, true);
    if (token !== navigationToken || metadata.videoId !== currentVideoId) return;
    if (probe) {
      audioFeatures = probe.features;
      audioBase64 = probe.audioBase64;
      audioMimeType = probe.mimeType;
      log.debug('audio probe complete', videoId, {
        rms: probe.features.rms,
        flatness: probe.features.spectralFlatness,
        clip: Boolean(probe.audioBase64),
      });
    }
  }

  setBadgeLoading('Classifying track…');
  log.info('classification started', videoId, metadata.title);
  try {
    const response = await withTimeout(
      sendMessage<{ ok: boolean; verdict?: Verdict; error?: string }>({
        type: 'CLASSIFY_TRACK',
        metadata,
        audioFeatures,
        audioBase64,
        audioMimeType,
      }),
      45000,
      'Classification',
    );

    if (token !== navigationToken || metadata.videoId !== currentVideoId) return;
    log.info('classification response', videoId, response?.ok, response?.verdict?.label, response?.error);
    if (!response?.ok || !response.verdict) {
      setBadgeError(response?.error || 'Classification failed');
      releaseGate();
      return;
    }

    currentVerdict = response.verdict;
    if (settings) setBadgeVerdict(response.verdict, settings);
    applyVerdictActions(response.verdict);
  } catch (err) {
    if (token !== navigationToken || metadata.videoId !== currentVideoId) return;
    const message = err instanceof Error ? err.message : String(err);
    log.error('classification failed', videoId, message);
    setBadgeError(message.includes('timed out') ? 'Classification timed out. Try again.' : message);
    releaseGate();
  }
}

let deepScanInFlight = false;

async function runDeepScan(): Promise<void> {
  if (deepScanInFlight) return;
  if (!currentMetadata || !currentVideoId) {
    setBadgeError('Wait for the track to finish loading, then try again.');
    return;
  }
  const metadata = currentMetadata;
  const scannedVideoId = currentVideoId;
  const scanToken = navigationToken;
  deepScanInFlight = true;
  setBadgeLoading('Capturing audio for deep scan…');
  try {
    settings = settings ?? (await requestSettings());
    log.info('deep scan started', scannedVideoId);
    const response = await withTimeout(
      sendMessage<{ ok: boolean; verdict?: Verdict; error?: string }>({
        type: 'DEEP_SCAN_WITH_METADATA',
        metadata,
      }),
      120000,
      'Deep scan',
    );
    if (scanToken !== navigationToken || scannedVideoId !== currentVideoId) return;
    log.info('deep scan response', scannedVideoId, response?.ok, response?.verdict?.label, response?.error);
    if (!response?.ok || !response.verdict) {
      setBadgeError(response?.error || 'Deep scan failed');
      return;
    }
    currentVerdict = response.verdict;
    if (settings) setBadgeVerdict(response.verdict, settings);
    applyVerdictActions(response.verdict);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error('deep scan failed', scannedVideoId, message);
    setBadgeError(message.includes('timed out') ? 'Deep scan timed out. Try again.' : message);
  } finally {
    deepScanInFlight = false;
  }
}

async function overrideVerdict(label: 'human' | 'ai' | 'uncertain' | 'unverified'): Promise<void> {
  if (!currentVideoId || label === 'unverified') return;
  const videoId = currentVideoId;
  const token = navigationToken;
  const response = await sendMessage<{ ok: boolean; verdict?: Verdict }>(
    { type: 'OVERRIDE_VERDICT', videoId, label } as BackgroundMessage,
  );
  if (token !== navigationToken || videoId !== currentVideoId) return;
  if (response?.ok && response.verdict) {
    currentVerdict = response.verdict;
    if (settings) setBadgeVerdict(response.verdict, settings);
    applyVerdictActions(response.verdict);
    if (currentMetadata) {
      void sendMessage({
        type: 'REPORT_VERDICT',
        metadata: currentMetadata,
        verdict: response.verdict,
      } as BackgroundMessage).catch((err) => log.warn('report failed', err));
    }
  }
}

async function trustChannel(trusted: boolean): Promise<void> {
  if (!currentMetadata?.channelId) return;
  await sendMessage({ type: 'TRUST_CHANNEL', channelId: currentMetadata.channelId, trusted } as BackgroundMessage);
  // Reclassify with updated trust.
  currentVideoId = null;
  await onNavigation();
}

function applyVerdictActions(verdict: Verdict | null): void {
  if (!settings?.enabled || !verdict) {
    restoreMute();
    return;
  }

  // The verdict is authoritative now; stop the pre-playback gate timer.
  gateActive = false;
  clearGateTimer();

  const video = document.querySelector<HTMLVideoElement>('video.html5-main-video, video');
  if (!video) return;
  // Do not mute or skip YouTube ads; only act on the requested track.
  if (document.querySelector('.ad-showing')) return;

  const shouldAct = verdict.label === 'ai';
  if (shouldAct && settings.autoMuteAi) {
    if (!video.muted) {
      video.muted = true;
      mutedByCohen = true;
    }
  } else {
    restoreMute(video);
  }

  if (shouldAct && settings.autoSkipAi) {
    // YouTube uses `.ytp-next-button`; YouTube Music uses `next-button` in the
    // player bar. Click whichever is present.
    const next = document.querySelector<HTMLElement>(
      '.ytp-next-button, ytmusic-player-bar .next-button, ytmusic-player-bar tp-yt-paper-icon-button.next-button',
    );
    next?.click();
  }
}

function beginPlaybackGate(activeSettings: Settings | null): void {
  if (!activeSettings?.enabled || !activeSettings.gatePlayback) return;
  if (!activeSettings.autoMuteAi && !activeSettings.autoSkipAi) return;

  gateActive = true;
  clearGateTimer();
  gateTimer = setTimeout(() => {
    gateTimer = null;
    if (gateActive) releaseGate();
  }, GATE_TIMEOUT_MS);

  // The video element may not exist yet on a fresh SPA navigation.
  if (attemptGateMute()) return;
  const poll = setInterval(() => {
    if (!gateActive || attemptGateMute()) clearInterval(poll);
  }, 150);
  setTimeout(() => clearInterval(poll), 2500);
}

function attemptGateMute(): boolean {
  if (!gateActive) return true;
  if (document.querySelector('.ad-showing')) return false;
  const video = document.querySelector<HTMLVideoElement>('video.html5-main-video, video');
  if (!video) return false;
  if (!video.muted) {
    video.muted = true;
    mutedByCohen = true;
  }
  return true;
}

function releaseGate(): void {
  gateActive = false;
  clearGateTimer();
  restoreMute();
}

function clearGateTimer(): void {
  if (gateTimer !== null) {
    clearTimeout(gateTimer);
    gateTimer = null;
  }
}

function restoreMute(video?: HTMLVideoElement | null): void {
  gateActive = false;
  clearGateTimer();
  const el = video ?? document.querySelector<HTMLVideoElement>('video.html5-main-video, video');
  if (el && mutedByCohen) {
    el.muted = false;
  }
  mutedByCohen = false;
}

function isMusicLikely(metadata: TrackMetadata): boolean {
  // A positive category is useful, but a negative one is not: plenty of music
  // videos are filed under Entertainment, People & Blogs, or Film.
  if (metadata.isMusicCategory === true) return true;
  if (location.hostname === 'music.youtube.com') return true;
  const blob = `${metadata.title} ${metadata.channelName} ${metadata.description} ${metadata.keywords.join(' ')}`;
  return /\b(music|song|songs|track|tracks|audio|cover|covers|remix|lyrics|album|single|beat|instrumental|vocals?)\b/i.test(
    blob,
  );
}

function updateBadgeVisibility(): void {
  const show = Boolean(settings?.enabled && settings?.showBadge && getCurrentVideoId());
  if (!show) {
    setBadgeHidden(true);
    return;
  }
  if (!document.querySelector('.cohen-badge')) {
    // Badge will be created on next navigation; no-op.
  }
  setBadgeHidden(false);
}

async function requestSettings(): Promise<Settings> {
  const response = await withTimeout(
    sendMessage<{ ok: boolean; settings: Settings }>({ type: 'GET_SETTINGS' } as BackgroundMessage),
    10000,
    'Settings request',
  );
  return response.settings;
}

function sendMessage<T>(message: BackgroundMessage | Record<string, unknown>): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
}
