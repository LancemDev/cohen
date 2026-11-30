import { addDoc, collection, doc, getDoc, serverTimestamp } from 'firebase/firestore';
import { ensureAnonymousAuth, getAuthInstance, getFirestoreDb } from './firebase-data';
import { isFirebaseConfigured } from '../config/firebase';
import type { TrackMetadata, Verdict } from '../utils/types';

export type KnownLabel = 'ai' | 'human' | 'uncertain';

export interface KnownEntity {
  label: KnownLabel;
  confidence?: number;
  source?: string;
  aiCount?: number;
  humanCount?: number;
}

export interface KnownLookup {
  video: KnownEntity | null;
  channel: KnownEntity | null;
  error?: string;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 500;

interface CacheEntry {
  value: KnownEntity | null;
  at: number;
}

const cache = new Map<string, CacheEntry>();
let unavailableUntil = 0;
const RETRY_AFTER_MS = 5 * 60 * 1000;
// The playback gate is muted while this runs. Do not let a cold Firestore
// connection hold the user in silence; the lookup promise keeps running and
// fills the cache for the next navigation.
const LOOKUP_TIMEOUT_MS = 1500;

/**
 * Read the curated shared lists. This is intentionally best-effort: a missing
 * network, signed-out worker, or locked-down rules must never block local
 * classification.
 */
export async function lookupKnownEntity(metadata: TrackMetadata): Promise<KnownLookup> {
  if (!isFirebaseConfigured()) return { video: null, channel: null };
  if (Date.now() < unavailableUntil) return { video: null, channel: null };

  const result = await withTimeout(lookupWork(metadata), LOOKUP_TIMEOUT_MS);
  if (result === 'timeout') {
    return { video: null, channel: null, error: 'Shared lookup timed out' };
  }
  return result;
}

async function lookupWork(metadata: TrackMetadata): Promise<KnownLookup> {
  try {
    await ensureAnonymousAuth();
  } catch (err) {
    unavailableUntil = Date.now() + RETRY_AFTER_MS;
    return {
      video: null,
      channel: null,
      error: `Shared lookup unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const [videoResult, channelResult] = await Promise.allSettled([
    readKnown('knownVideos', metadata.videoId, 'video'),
    metadata.channelId
      ? readKnown('knownChannels', metadata.channelId, 'channel')
      : Promise.resolve(null),
  ]);

  const error =
    videoResult.status === 'rejected' || channelResult.status === 'rejected'
      ? `Shared lookup failed: ${firstReason(videoResult, channelResult)}`
      : undefined;
  if (error) unavailableUntil = Date.now() + RETRY_AFTER_MS;

  return {
    video: videoResult.status === 'fulfilled' ? videoResult.value : null,
    channel: channelResult.status === 'fulfilled' ? channelResult.value : null,
    error,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function reportVerdict(metadata: TrackMetadata, verdict: Verdict): Promise<boolean> {
  if (!isFirebaseConfigured()) return false;
  await ensureAnonymousAuth();
  const uid = getAuthInstance().currentUser?.uid;
  if (!uid) throw new Error('Anonymous sign-in did not return a user');

  const label: KnownLabel =
    verdict.label === 'ai' || verdict.label === 'human' ? verdict.label : 'uncertain';

  await addDoc(collection(getFirestoreDb(), 'reports'), {
    uid,
    videoId: metadata.videoId,
    channelId: metadata.channelId || null,
    title: metadata.title.slice(0, 200),
    label,
    aiScore: verdict.aiScore,
    confidence: verdict.confidence,
    source: verdict.source,
    reasons: verdict.reasons.slice(0, 5),
    createdAt: serverTimestamp(),
  });
  return true;
}

async function readKnown(
  collectionName: 'knownVideos' | 'knownChannels',
  id: string,
  kind: 'video' | 'channel',
): Promise<KnownEntity | null> {
  if (!id) return null;
  const cacheKey = `${kind}:${id}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  let value: KnownEntity | null = null;
  try {
    const snapshot = await getDoc(doc(getFirestoreDb(), collectionName, id));
    value = snapshot.exists() ? normalize(snapshot.data()) : null;
  } catch (err) {
    // Cache the miss briefly so a broken backend does not add latency to every
    // classification, then rethrow for the caller's diagnostic.
    putCache(cacheKey, null);
    throw err;
  }
  putCache(cacheKey, value);
  return value;
}

function normalize(data: Record<string, unknown>): KnownEntity | null {
  const label = data.label;
  if (label !== 'ai' && label !== 'human' && label !== 'uncertain') return null;
  const confidence = typeof data.confidence === 'number' ? data.confidence : undefined;
  return {
    label,
    confidence,
    source: typeof data.source === 'string' ? data.source : undefined,
    aiCount: typeof data.aiCount === 'number' ? data.aiCount : undefined,
    humanCount: typeof data.humanCount === 'number' ? data.humanCount : undefined,
  };
}

function putCache(key: string, value: KnownEntity | null): void {
  cache.set(key, { value, at: Date.now() });
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
}

function firstReason(
  video: PromiseSettledResult<KnownEntity | null>,
  channel: PromiseSettledResult<KnownEntity | null>,
): string {
  const rejected = [video, channel].find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (!rejected) return 'unknown error';
  return rejected.reason instanceof Error ? rejected.reason.message : String(rejected.reason);
}
