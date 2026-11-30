import { DEFAULT_SETTINGS, type Settings, type Verdict, type VerdictLabel } from '../utils/types';
import { ALGORITHM_VERSION } from '../signals/version';
import { log, mergeSettings } from '../utils/core';

/** Heuristic-only results expire quickly so the model gets another chance. */
const HEURISTIC_TTL_HOURS = 1;

const KEYS = {
  settings: 'settings',
  verdicts: 'verdicts',
  channelTrust: 'channelTrust',
  channelReputation: 'channelReputation',
} as const;

type VerdictCache = Record<string, Verdict>;
type ChannelTrust = Record<string, 'trusted' | 'blocked'>;
export interface ChannelReputationEntry {
  ai: number;
  human: number;
  lastAt: number;
}
type ChannelReputation = Record<string, ChannelReputationEntry>;

export async function getSettings(): Promise<Settings> {
  const data = await chrome.storage.local.get(KEYS.settings);
  return mergeSettings(data[KEYS.settings] as Partial<Settings> | undefined);
}

export async function setSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await getSettings();
  const next = mergeSettings({ ...current, ...patch });
  await chrome.storage.local.set({ [KEYS.settings]: next });
  return next;
}

export async function onSettingsChanged(
  fn: (settings: Settings) => void,
): Promise<void> {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[KEYS.settings]) return;
    fn(mergeSettings(changes[KEYS.settings].newValue as Partial<Settings>));
  });
}

export async function getVerdict(videoId: string): Promise<Verdict | null> {
  const data = await chrome.storage.local.get(KEYS.verdicts);
  const cache = (data[KEYS.verdicts] as VerdictCache | undefined) ?? {};
  const verdict = cache[videoId] ?? null;
  // Verdicts created before metadata fingerprints were introduced can be
  // paired with the wrong SPA video, so never serve them again. The same
  // applies to verdicts produced by older scoring logic.
  if (!verdict?.metadataFingerprint) return null;
  if (verdict.algorithmVersion !== ALGORITHM_VERSION) return null;
  return verdict;
}

export async function getVerdictCache(): Promise<VerdictCache> {
  const data = await chrome.storage.local.get(KEYS.verdicts);
  return (data[KEYS.verdicts] as VerdictCache | undefined) ?? {};
}

export async function putVerdict(verdict: Verdict, ttlHours: number): Promise<void> {
  const cache = await getVerdictCache();
  pruneCache(cache, ttlHours);
  const ttl = verdict.source === 'heuristic' ? Math.min(ttlHours, HEURISTIC_TTL_HOURS) : ttlHours;
  cache[verdict.videoId] = {
    ...verdict,
    algorithmVersion: ALGORITHM_VERSION,
  };
  // Store the effective expiry so pruning does not need to re-derive it.
  (cache[verdict.videoId] as Verdict & { expiresAt?: number }).expiresAt =
    Date.now() + ttl * 60 * 60 * 1000;
  await chrome.storage.local.set({ [KEYS.verdicts]: cache });
}

export async function overrideVerdict(
  videoId: string,
  label: VerdictLabel,
): Promise<Verdict | null> {
  const cache = await getVerdictCache();
  const existing = cache[videoId];
  if (!existing) return null;
  const next: Verdict = {
    ...existing,
    label,
    summary: `Manually marked as ${label}.`,
    reasons: [`Manual override by user (${label}).`, ...existing.reasons].slice(0, 6),
    evidence: [
      {
        id: 'manual-override',
        label: 'Manual override',
        detail: `User set verdict to ${label}`,
        weight: label === 'ai' ? 1 : label === 'human' ? -1 : 0,
        source: 'user' as const,
      },
      ...existing.evidence,
    ].slice(0, 12),
    source: 'user',
    analyzedAt: Date.now(),
    algorithmVersion: ALGORITHM_VERSION,
  };
  cache[videoId] = next;
  await chrome.storage.local.set({ [KEYS.verdicts]: cache });
  return next;
}

export async function clearVerdictCache(): Promise<void> {
  await chrome.storage.local.set({ [KEYS.verdicts]: {} });
}

function pruneCache(cache: VerdictCache, ttlHours: number): void {
  const cutoff = Date.now() - ttlHours * 60 * 60 * 1000;
  for (const [id, verdict] of Object.entries(cache)) {
    const expiresAt = (verdict as Verdict & { expiresAt?: number } | undefined)?.expiresAt;
    const expired = expiresAt ? Date.now() > expiresAt : !verdict?.analyzedAt || verdict.analyzedAt < cutoff;
    if (expired || !verdict.metadataFingerprint || verdict.algorithmVersion !== ALGORITHM_VERSION) {
      delete cache[id];
    }
  }
}

export async function getChannelTrust(): Promise<ChannelTrust> {
  const data = await chrome.storage.local.get(KEYS.channelTrust);
  return (data[KEYS.channelTrust] as ChannelTrust | undefined) ?? {};
}

export async function setChannelTrust(
  channelId: string,
  trusted: boolean | null,
): Promise<ChannelTrust> {
  const trust = await getChannelTrust();
  if (trusted === null) delete trust[channelId];
  else trust[channelId] = trusted ? 'trusted' : 'blocked';
  await chrome.storage.local.set({ [KEYS.channelTrust]: trust });
  // Trust changes must not be masked by stale verdicts for that channel.
  await clearVerdictCache();
  log.debug('channel trust updated', channelId, trust[channelId]);
  return trust;
}

export async function getChannelTrustFor(channelId: string): Promise<'trusted' | 'blocked' | null> {
  if (!channelId) return null;
  const trust = await getChannelTrust();
  return trust[channelId] ?? null;
}

export async function getChannelReputationFor(channelId: string): Promise<ChannelReputationEntry | null> {
  if (!channelId) return null;
  const data = await chrome.storage.local.get(KEYS.channelReputation);
  const rep = (data[KEYS.channelReputation] as ChannelReputation | undefined) ?? {};
  return rep[channelId] ?? null;
}

/**
 * Accumulate a small local channel profile. This is the on-device seed of the
 * shared Firebase reputation later: a channel that repeatedly produces
 * confident AI verdicts should make its next undisclosed upload easier to flag.
 */
export async function recordChannelVerdict(channelId: string, verdict: Verdict): Promise<void> {
  if (!channelId) return;
  if (verdict.label !== 'ai' && verdict.label !== 'human') return;
  if (verdict.confidence < 0.65) return;
  if (verdict.source === 'user') return;

  const data = await chrome.storage.local.get(KEYS.channelReputation);
  const rep = (data[KEYS.channelReputation] as ChannelReputation | undefined) ?? {};
  const entry = rep[channelId] ?? { ai: 0, human: 0, lastAt: 0 };
  if (verdict.label === 'ai') entry.ai = Math.min(50, entry.ai + 1);
  else entry.human = Math.min(50, entry.human + 1);
  entry.lastAt = Date.now();
  rep[channelId] = entry;

  // Keep the profile bounded.
  const entries = Object.entries(rep);
  if (entries.length > 500) {
    entries
      .sort((a, b) => a[1].lastAt - b[1].lastAt)
      .slice(0, entries.length - 500)
      .forEach(([id]) => delete rep[id]);
  }

  await chrome.storage.local.set({ [KEYS.channelReputation]: rep });
}
