import { collectMetadataEvidence, scoreMetadataEvidence } from './metadata';
import type { AudioFeatures, Settings, SignalEvidence, TrackMetadata, Verdict, VerdictLabel } from '../utils/types';
import { clamp, hashString } from '../utils/core';
import { ALGORITHM_VERSION } from './version';

export interface KnownEntities {
  video?: { label: 'ai' | 'human' | 'uncertain'; confidence?: number } | null;
  channel?: { label: 'ai' | 'human' | 'uncertain'; confidence?: number } | null;
}

const PRIOR_LOG_ODDS = -0.35;
const METADATA_CAP = 2.6;
const AUDIO_CAP = 0.5;
const AUDIO_SCALE = 1.2;

export function buildHeuristicVerdict(
  metadata: TrackMetadata,
  settings: Settings,
  audioFeatures?: AudioFeatures,
  channelTrust?: 'trusted' | 'blocked' | null,
  channelReputation?: { ai: number; human: number; lastAt: number } | null,
  knownEntities?: KnownEntities | null,
): Verdict {
  if (channelTrust === 'trusted') {
    return trustedVerdict(metadata, 'Channel is on your trusted list.');
  }
  if (channelTrust === 'blocked') {
    return blockedVerdict(metadata, 'Channel is on your blocked list.');
  }

  const evidence = collectMetadataEvidence(metadata);
  if (audioFeatures) evidence.push(...audioEvidence(audioFeatures));
  if (channelReputation) {
    const { ai, human } = channelReputation;
    if (ai >= 2 && ai >= human * 2 + 1) {
      const strong = ai >= 3;
      evidence.push({
        id: 'channel-history-ai',
        label: 'Channel history',
        detail: `You have flagged ${ai} previous track${ai === 1 ? '' : 's'} from this channel as AI.`,
        weight: strong ? 0.55 : 0.35,
        source: 'metadata',
        strong,
      });
    } else if (human >= 3 && human >= ai * 2 + 1) {
      evidence.push({
        id: 'channel-history-human',
        label: 'Channel history',
        detail: `You have marked ${human} previous tracks from this channel as human-made.`,
        weight: -0.35,
        source: 'metadata',
      });
    }
  }

  const knownVideo = knownEntities?.video ?? null;
  const knownChannel = knownEntities?.channel ?? null;
  if (knownVideo?.label === 'ai') {
    evidence.push({
      id: 'known-video-ai',
      label: 'Shared list',
      detail: 'This video is marked as AI-generated in Cohen’s shared list.',
      weight: 0.85,
      source: 'cache',
      strong: true,
    });
  } else if (knownVideo?.label === 'human') {
    evidence.push({
      id: 'known-video-human',
      label: 'Shared list',
      detail: 'This video is marked as human-made in Cohen’s shared list.',
      weight: -0.9,
      source: 'cache',
    });
  } else if (knownChannel?.label === 'ai') {
    evidence.push({
      id: 'known-channel-ai',
      label: 'Shared list',
      detail: 'This channel is marked as AI music in Cohen’s shared list.',
      weight: 0.7,
      source: 'cache',
      strong: true,
    });
  } else if (knownChannel?.label === 'human') {
    evidence.push({
      id: 'known-channel-human',
      label: 'Shared list',
      detail: 'This channel is marked as human-made in Cohen’s shared list.',
      weight: -0.6,
      source: 'cache',
    });
  }

  const strongAiDisclosure = hasStrongAiDisclosure(evidence);
  let score = scoreFromEvidence(evidence, audioFeatures);
  let confidence = confidenceFromEvidence(evidence, audioFeatures, strongAiDisclosure);

  // A direct provenance disclosure ("made with Suno", "AI-generated") is not
  // something an uncertain model may average away. Make it authoritative.
  if (strongAiDisclosure) {
    score = Math.max(score, 84);
    confidence = Math.max(confidence, 0.82);
  }

  // Curated shared-list entries outrank local inference. A human entry on the
  // exact video is authoritative; a channel-level entry is strong but soft.
  if (knownVideo?.label === 'human') {
    score = Math.min(score, 10);
    confidence = Math.max(confidence, 0.95);
  } else if (knownVideo?.label === 'ai') {
    score = Math.max(score, 95);
    confidence = Math.max(confidence, 0.95);
  } else if (knownChannel?.label === 'human') {
    score = Math.min(score, 35);
    confidence = Math.max(confidence, 0.75);
  } else if (knownChannel?.label === 'ai') {
    score = Math.max(score, 86);
    confidence = Math.max(confidence, 0.8);
  }

  const hardAi = strongAiDisclosure && knownVideo?.label !== 'human';
  let label = labelForScore(score, confidence, settings, hardAi);

  const reasons = evidence
    .slice()
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
    .slice(0, 5)
    .map((e) => e.detail);

  const noEvidence = reasons.length === 0;
  if (noEvidence) {
    reasons.push('No strong AI-music signals found in metadata; treating as unverified rather than certain.');
    label = 'unverified';
  }

  return {
    videoId: metadata.videoId,
    label,
    aiScore: Math.round(score),
    confidence,
    summary: summaryFor(label, score, noEvidence),
    reasons,
    evidence,
    source: 'heuristic',
    analyzedAt: Date.now(),
    audioAnalyzed: Boolean(audioFeatures),
    metadataFingerprint: fingerprintMetadata(metadata),
    algorithmVersion: ALGORITHM_VERSION,
    stage: audioFeatures ? 'audio' : 'metadata',
  };
}

export function mergeVerdicts(base: Verdict, model: Verdict, settings: Settings): Verdict {
  // Model verdict carries structured reasoning; heuristics provide hard
  // signals. Fuse them in log-odds space with per-family caps so one verbose
  // model answer cannot drown out a direct disclosure.
  const evidence = dedupe([...base.evidence, ...model.evidence]);
  const strongAiDisclosure = hasStrongAiDisclosure(base.evidence);
  const strongHumanEvidence = base.evidence.some(
    (e) => (e.source === 'metadata' || e.source === 'cache') && e.weight <= -0.18 && !strongAiDisclosure,
  );

  const baseLogOdds = logit(base.aiScore / 100);
  const modelLogOdds = logit(model.aiScore / 100);

  let fused =
    clamp(baseLogOdds, -2.4, 2.4) * 0.35 + clamp(modelLogOdds, -3, 3) * 0.65;

  if (strongAiDisclosure) {
    fused = Math.max(fused, logit(0.84));
  } else if (strongHumanEvidence && model.label !== 'ai') {
    // Do not let a model alone flip a video with concrete human-production
    // credits into an AI verdict.
    fused = Math.min(fused, Math.max(logit(0.42), baseLogOdds * 0.7));
  }

  let score = clamp(sigmoid(fused) * 100, 0, 100);

  const agree = base.aiScore >= 50 === model.aiScore >= 50;
  let confidence = agree
    ? clamp(Math.max(model.confidence, base.confidence * 0.8) + 0.05, 0, 0.98)
    : clamp(Math.max(model.confidence, base.confidence) * 0.8, 0, 0.9);

  if (strongAiDisclosure) confidence = Math.max(confidence, 0.82);

  // SEAM has its own audio-only AI-music threshold. Preserve its advisory
  // verdict rather than diluting it into a neutral metadata baseline, while
  // still fusing its evidence with Firebase shared-list/metadata evidence.
  const seamAi = model.label === 'ai' && model.model?.startsWith('seam:') === true;
  if (seamAi) confidence = Math.max(confidence, 0.75);
  const hardAi = strongAiDisclosure || seamAi;
  if (hardAi) score = Math.max(score, settings.aiThreshold);

  const label = labelForScore(score, confidence, settings, hardAi);

  const reasons = dedupeStrings([...model.reasons, ...base.reasons]).slice(0, 6);
  if (strongAiDisclosure) {
    reasons.unshift('Explicit AI disclosure in the metadata overrides the model’s uncertainty.');
  }

  return {
    ...model,
    label,
    aiScore: Math.round(score),
    confidence,
    summary: summaryFor(label, score, false),
    reasons: reasons.slice(0, 6),
    evidence: evidence.slice(0, 12),
    source: model.source === 'on-device' ? 'hybrid' : model.source,
    analyzedAt: Date.now(),
    metadataFingerprint: base.metadataFingerprint,
    algorithmVersion: ALGORITHM_VERSION,
    stage: base.stage,
    modelStatus: 'ok',
    modelError: undefined,
  };
}

export function hasStrongAiDisclosure(evidence: SignalEvidence[]): boolean {
  return evidence.some(
    (e) => (e.source === 'metadata' || e.source === 'cache') && e.strong === true,
  );
}

function audioEvidence(f: AudioFeatures): SignalEvidence[] {
  const out: SignalEvidence[] = [];
  if (f.spectralFlatness > 0.28 && f.dynamicRangeDb < 8) {
    out.push({
      id: 'audio-flat-compressed',
      label: 'Audio signal',
      detail: 'Audio is unusually flat and compressed, which can appear in synthetic tracks (weak signal).',
      weight: 0.12,
      source: 'audio',
    });
  }
  if (f.dynamicRangeDb > 14 && f.rhythmicStability < 0.7) {
    out.push({
      id: 'audio-dynamic-human',
      label: 'Audio signal',
      detail: 'Audio shows wider dynamic variation and less rigid rhythm (weak human signal).',
      weight: -0.1,
      source: 'audio',
    });
  }
  if (f.silenceRatio > 0.35) {
    out.push({
      id: 'audio-silence',
      label: 'Audio signal',
      detail: 'Track contains natural pauses or silence gaps.',
      weight: -0.05,
      source: 'audio',
    });
  }
  return out;
}

function scoreFromEvidence(evidence: SignalEvidence[], audioFeatures?: AudioFeatures): number {
  if (evidence.length === 0) return 50;
  const metadata = evidence.filter((e) => e.source === 'metadata');
  const audio = evidence.filter((e) => e.source === 'audio');

  // Metadata keeps its current calibrated linear mapping, but bounded.
  let logOdds = logit(scoreMetadataEvidence(metadata) / 100);
  logOdds = clamp(logOdds, -METADATA_CAP, METADATA_CAP);

  if (audio.length > 0) {
    const audioLogOdds = audio.reduce((sum, e) => sum + e.weight, 0) * AUDIO_SCALE;
    logOdds += clamp(audioLogOdds, -AUDIO_CAP, AUDIO_CAP);
  }

  return clamp(sigmoid(logOdds) * 100, 0, 100);
}

function confidenceFromEvidence(
  evidence: SignalEvidence[],
  audioFeatures: AudioFeatures | undefined,
  strongAiDisclosure: boolean,
): number {
  const strength = evidence.reduce((s, e) => s + Math.abs(e.weight), 0);
  let confidence = clamp(0.25 + strength * 0.6, 0.2, 0.92);
  if (audioFeatures) confidence = clamp(confidence + 0.05, 0, 0.95);
  if (strongAiDisclosure) confidence = Math.max(confidence, 0.82);
  return confidence;
}

/**
 * The single place where a score becomes a label. No later stage may demote an
 * AI verdict for low confidence; confidence is enforced here exactly once.
 */
function labelForScore(
  score: number,
  confidence: number,
  settings: Settings,
  hardAi = false,
): VerdictLabel {
  if (hardAi) return 'ai';
  if (score >= settings.aiThreshold) {
    return confidence >= settings.minAiConfidence ? 'ai' : 'uncertain';
  }
  if (score >= settings.uncertainThreshold) return 'uncertain';
  if (score <= 30 && confidence >= 0.35) return 'human';
  return confidence < 0.35 ? 'uncertain' : 'human';
}

function summaryFor(label: VerdictLabel, score: number, noEvidence: boolean): string {
  if (noEvidence) {
    return 'No AI-music evidence found in metadata. This is a neutral result, not a human verdict. Enable Cloud escalation and use Deep scan for audio analysis.';
  }
  if (label === 'ai') return `Likely AI-generated (score ${Math.round(score)}).`;
  if (label === 'human') return `Likely human-made (score ${Math.round(score)}).`;
  return `Uncertain provenance (score ${Math.round(score)}).`;
}

function trustedVerdict(metadata: TrackMetadata, reason: string): Verdict {
  return {
    videoId: metadata.videoId,
    label: 'human',
    aiScore: 5,
    confidence: 0.99,
    summary: 'Trusted by your channel allowlist.',
    reasons: [reason],
    evidence: [{ id: 'trust', label: 'User trust', detail: reason, weight: -1, source: 'user' }],
    source: 'user',
    analyzedAt: Date.now(),
    audioAnalyzed: false,
    metadataFingerprint: fingerprintMetadata(metadata),
    algorithmVersion: ALGORITHM_VERSION,
    stage: 'metadata',
    modelStatus: 'ok',
  };
}

function blockedVerdict(metadata: TrackMetadata, reason: string): Verdict {
  return {
    videoId: metadata.videoId,
    label: 'ai',
    aiScore: 99,
    confidence: 0.99,
    summary: 'Blocked by your channel blocklist.',
    reasons: [reason],
    evidence: [{ id: 'block', label: 'User block', detail: reason, weight: 1, source: 'user' }],
    source: 'user',
    analyzedAt: Date.now(),
    audioAnalyzed: false,
    metadataFingerprint: fingerprintMetadata(metadata),
    algorithmVersion: ALGORITHM_VERSION,
    stage: 'metadata',
    modelStatus: 'ok',
  };
}

export function fingerprintMetadata(metadata: TrackMetadata): string {
  return hashString(
    [
      metadata.videoId,
      metadata.title,
      metadata.channelId,
      metadata.channelName,
      metadata.description,
      metadata.keywords.join('|'),
    ].join('\n'),
  );
}

function logit(probability: number): number {
  const p = clamp(probability, 0.02, 0.98);
  return Math.log(p / (1 - p));
}

function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

function dedupe(evidence: SignalEvidence[]): SignalEvidence[] {
  const seen = new Set<string>();
  return evidence.filter((e) => {
    const k = `${e.id}|${e.detail}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((v) => {
    const k = v.trim().toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
