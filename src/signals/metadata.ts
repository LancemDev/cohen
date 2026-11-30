import type { SignalEvidence, TrackMetadata } from '../utils/types';

interface MatchContext {
  title: string;
  channel: string;
  description: string;
}

type Pattern = [RegExp, string, number, boolean?];

const AI_TITLE_PATTERNS: Pattern[] = [
  [/\b(ai|a\.i\.)\s*(cover|version|remix|song|music|track|generated)\b/i, 'Title references AI-generated music', 0.45],
  [/\b(ai|a\.i\.)\s*cover\b/i, 'Title says the cover is AI-generated', 0.5, true],
  [/\b(ai\s*artist|ai\s*singer|ai\s*voice)\b/i, 'Title references an AI artist or voice', 0.35],
  [/\b(suno|udio|riffusion|boomy|aiva|soundraw|mubert)\b/i, 'Title references an AI music tool', 0.5],
  [/\b(suno|udio)\b.*\b(song|track|music|cover|remix|beat)\b/i, 'Title pairs an AI music tool with a release', 0.55, true],
  [/\b(song|track|music|cover|remix|beat)\b.*\b(suno|udio)\b/i, 'Title pairs a release with an AI music tool', 0.55, true],
  [/\bmade\s+with\s+(suno|udio|ai)\b/i, 'Title says track was made with AI', 0.55, true],
  [/\bai[- ]generated\b/i, 'Title explicitly says AI-generated', 0.6, true],
  [/\b(generated|created|produced)\s+(by|with|using)\s+(ai|a\.i\.)\b/i, 'Title states AI generated the track', 0.55, true],
];

const HUMAN_TITLE_PATTERNS: Pattern[] = [
  [/\b(official\s+video|official\s+audio|official\s+music\s+video)\b/i, 'Title suggests an official release', -0.18],
  [/\b(live|acoustic|session|rehearsal|soundcheck)\b/i, 'Title suggests a live or acoustic performance', -0.22],
  [/\b(cover\s+by|performed\s+by)\b/i, 'Title credits a human performer', -0.12],
  [/\b(feat\.?|featuring)\b/i, 'Title credits a featured human artist', -0.08],
];

const AI_CHANNEL_PATTERNS: Pattern[] = [
  [/\b(ai\s*music|ai\s*songs|suno|udio|ai\s*covers?)\b/i, 'Channel name is associated with AI music', 0.35],
  [/\b(ai\s*generated|synthetic\s*music)\b/i, 'Channel name describes AI-generated music', 0.4],
];

const HUMAN_CHANNEL_PATTERNS: Pattern[] = [
  [/\bvevo\b/i, 'Channel is an official VEVO artist channel', -0.25],
  [/\s-\s*topic$/i, 'Channel is a YouTube auto-generated artist topic channel', -0.2],
  [/\b(records|recordings|music group|entertainment)\b/i, 'Channel looks like an established label', -0.1],
];

const AI_DESCRIPTION_PATTERNS: Pattern[] = [
  [/\b(created|generated|made|produced)\s+(with|using|by)\s+(suno|udio|ai|artificial intelligence)\b/i, 'Description discloses AI generation', 0.55, true],
  [/\bthis\s+(song|track|music)\s+(was|is)\s+(created|generated|made)\s+(with|using)\s+ai\b/i, 'Description discloses AI creation', 0.55, true],
  [/\bai[- ]generated\s+(music|song|track|audio)\b/i, 'Description labels audio as AI-generated', 0.55, true],
  [/\b(lyrics|vocals|instrumental)\s+(were\s+)?(created|generated)\s+(with|using|by)\s+(ai|suno|udio)\b/i, 'Description discloses AI-generated vocals or lyrics', 0.55, true],
  [/#suno\b|#udio\b|#aimusic\b|#aigeneratedmusic\b/i, 'Description contains AI-music hashtags', 0.3],
];

const HUMAN_DESCRIPTION_PATTERNS: Pattern[] = [
  [/\b(written\s+by|composed\s+by|produced\s+by|lyrics\s+by)\b/i, 'Description includes songwriting credits', -0.12],
  [/\b(recorded\s+at|mixed\s+by|mastered\s+by)\b/i, 'Description includes production credits', -0.12],
  [/\b(spotify|bandcamp|apple music|vinyl|cd)\b/i, 'Description links to established release channels', -0.08],
];

const AI_MUSIC_TOOL = /\b(suno|udio|riffusion|boomy|aiva|soundraw|mubert)\b/i;

export function collectMetadataEvidence(metadata: TrackMetadata): SignalEvidence[] {
  const ctx: MatchContext = {
    title: metadata.title,
    channel: metadata.channelName,
    description: metadata.description,
  };

  const evidence: SignalEvidence[] = [];

  collectPatterns(evidence, ctx.title, 'title', AI_TITLE_PATTERNS, 'Title signal');
  collectPatterns(evidence, ctx.title, 'title', HUMAN_TITLE_PATTERNS, 'Title signal');
  collectPatterns(evidence, ctx.channel, 'channel', AI_CHANNEL_PATTERNS, 'Channel signal');
  collectPatterns(evidence, ctx.channel, 'channel', HUMAN_CHANNEL_PATTERNS, 'Channel signal');
  collectPatterns(evidence, ctx.description, 'desc', AI_DESCRIPTION_PATTERNS, 'Description signal');
  collectPatterns(evidence, ctx.description, 'desc', HUMAN_DESCRIPTION_PATTERNS, 'Description signal');

  if (metadata.keywords.some((k) => /\b(ai music|suno|udio|ai generated)\b/i.test(k))) {
    evidence.push(makeEvidence('keyword-ai', 'Metadata keyword', 'Video keywords include AI-music terms', 0.25));
  }

  // A title that names a generative-music tool is a strong signal unless the
  // title is clearly editorial ("How to use Suno", "Suno review").
  const editorial = /\b(explained|documentary|tutorial|how\s+to|review|news|breakdown|interview|podcast|vs\.?)\b/i;
  if (AI_MUSIC_TOOL.test(ctx.title) && !editorial.test(ctx.title)) {
    evidence.push(
      makeEvidence('title-tool-strong', 'Title signal', 'Title names an AI music tool', 0.2, true),
    );
  }

  if (metadata.isMusicCategory === false) {
    evidence.push(
      makeEvidence(
        'category-non-music',
        'Metadata category',
        'Video is not categorized as music, so AI-music filtering is less relevant.',
        -0.15,
      ),
    );
  }

  return dedupeEvidence(evidence);
}

function collectPatterns(
  out: SignalEvidence[],
  value: string,
  scope: string,
  patterns: Pattern[],
  label: string,
): void {
  for (const [re, reason, weight, strong] of patterns) {
    if (re.test(value)) {
      out.push(makeEvidence(`${scope}:${re.source}`, label, reason, weight, strong));
    }
  }
}

function makeEvidence(
  id: string,
  label: string,
  detail: string,
  weight: number,
  strong = false,
): SignalEvidence {
  return { id, label, detail, weight, source: 'metadata', strong };
}

function dedupeEvidence(items: SignalEvidence[]): SignalEvidence[] {
  const seen = new Set<string>();
  const out: SignalEvidence[] = [];
  for (const item of items) {
    const key = `${item.label}|${item.detail}|${item.weight}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function scoreMetadataEvidence(evidence: SignalEvidence[]): number {
  if (evidence.length === 0) return 50;
  const total = evidence.reduce((sum, e) => sum + e.weight, 0);
  // Log-odds mapping with a slight human prior and a bounded contribution so
  // repeated weak keywords cannot accumulate into a false positive.
  const logOdds = Math.max(-2.8, Math.min(2.8, total * 2.2 - 0.1));
  return (1 / (1 + Math.exp(-logOdds))) * 100;
}
