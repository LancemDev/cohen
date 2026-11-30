import { SEAM_PROXY_URL } from '../config/firebase.local';
import type { TrackMetadata, Verdict } from '../utils/types';
import { clamp } from '../utils/core';
import { ALGORITHM_VERSION } from '../signals/version';

const SEAM_MODEL_FALLBACK = 'seam';

export interface SeamAudio {
  base64: string;
  mimeType: string;
}

interface SeamScan {
  id?: string;
  status?: 'queued' | 'scanning' | 'done' | 'failed';
  verdict?: 'likely_ai' | 'likely_human' | null;
  ai_likelihood?: number | null;
  model?: string | null;
  generator?: { identified?: boolean; label?: string | null; confidence?: string | null; score?: number | null } | null;
  error?: string | { code?: string; message?: string } | null;
  scanned_at?: string | null;
}

export function isSeamConfigured(): boolean {
  return typeof SEAM_PROXY_URL === 'string' && SEAM_PROXY_URL.length > 0 && !SEAM_PROXY_URL.startsWith('YOUR_');
}

/**
 * Ask a Firebase-hosted proxy to scan audio with SEAM. The SEAM API key lives
 * only in the proxy (Firebase Secret Manager / function environment), never in
 * the Chrome extension or repository.
 */
export async function classifyWithSeam(
  metadata: TrackMetadata,
  audio: SeamAudio,
  aiThreshold = 70,
  uncertainThreshold = 45,
): Promise<Verdict | null> {
  if (!isSeamConfigured()) return null;

  const response = await fetch(SEAM_PROXY_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      audioBase64: audio.base64,
      mimeType: audio.mimeType,
      videoId: metadata.videoId,
      title: metadata.title,
      channelName: metadata.channelName,
      reference: `cohen:${metadata.videoId}`,
      uploader: `cohen-extension`,
    }),
  });

  if (!response.ok) return null;
  const scan = (await response.json()) as SeamScan;
  return seamScanToVerdict(metadata, scan, aiThreshold, uncertainThreshold);
}

function seamScanToVerdict(
  metadata: TrackMetadata,
  scan: SeamScan,
  aiThreshold: number,
  uncertainThreshold: number,
): Verdict | null {
  if (scan.status === 'failed') return null;
  const likelihood = typeof scan.ai_likelihood === 'number' ? clamp(scan.ai_likelihood, 0, 1) : null;
  if (likelihood === null) return null;

  const likelyAi = scan.verdict === 'likely_ai' || (scan.verdict == null && likelihood >= 0.5);
  const rawScore = Math.round(likelihood * 100);
  const aiScore = likelyAi ? Math.max(aiThreshold, rawScore) : Math.min(uncertainThreshold - 1, rawScore);
  const confidence = clamp(Math.abs(likelihood - 0.5) * 2, 0.5, 0.95);
  const generator = scan.generator?.identified && scan.generator.label
    ? ` Generator guess: ${scan.generator.label} (advisory).`
    : '';
  const model = `seam:${scan.model ?? SEAM_MODEL_FALLBACK}`;

  return {
    videoId: metadata.videoId,
    label: likelyAi ? 'ai' : 'human',
    aiScore,
    confidence,
    summary: likelyAi
      ? `SEAM says likely AI-generated (AI likelihood ${rawScore}/100).`
      : `SEAM says likely human-made (AI likelihood ${rawScore}/100).`,
    reasons: [
      `SEAM audio-only verdict: ${scan.verdict ?? (likelyAi ? 'likely_ai' : 'likely_human')}; AI likelihood ${rawScore}/100.${generator}`,
      scan.scanned_at ? `SEAM scanned at ${scan.scanned_at}.` : 'SEAM scan complete.',
    ],
    evidence: [
      {
        id: 'seam-ai-music',
        label: 'SEAM AI music detection',
        detail: `AI likelihood ${rawScore}/100; verdict ${scan.verdict ?? 'unspecified'}.${generator}`,
        weight: likelyAi ? 0.85 : -0.75,
        source: 'model',
      },
    ],
    source: 'cloud',
    model,
    analyzedAt: Date.now(),
    audioAnalyzed: true,
    algorithmVersion: ALGORITHM_VERSION,
    stage: 'deep',
    modelStatus: 'ok',
  };
}
