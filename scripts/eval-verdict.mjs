import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const outdir = await mkdtemp(path.join(tmpdir(), 'cohen-eval-'));
const outfile = path.join(outdir, 'verdict.mjs');

try {
  await build({
    entryPoints: ['src/signals/verdict.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'silent',
  });

  const { buildHeuristicVerdict, mergeVerdicts } = await import(pathToFileURL(outfile).href);

  const settings = {
    enabled: true,
    autoMuteAi: true,
    autoSkipAi: false,
    aiThreshold: 70,
    uncertainThreshold: 45,
    cloudEscalation: false,
    minAiConfidence: 0.65,
    cacheTtlHours: 168,
    showBadge: true,
    gatePlayback: true,
    probeAudio: true,
    screenLists: true,
    debugLogging: false,
  };

  const base = {
    videoId: 'eval',
    title: '',
    channelName: '',
    channelId: 'channel',
    channelUrl: '',
    description: '',
    durationSeconds: null,
    watchUrl: 'https://www.youtube.com/watch?v=eval',
    keywords: [],
    isMusicCategory: null,
    capturedAt: Date.now(),
  };

  const cases = [
    { name: 'description: made with Suno', patch: { description: 'This track was made with Suno AI.' }, expect: 'ai' },
    { name: 'description: AI-generated music', patch: { description: 'AI-generated music for your videos.' }, expect: 'ai' },
    { name: 'title: AI-generated', patch: { title: 'My AI-Generated Song' }, expect: 'ai' },
    { name: 'title: AI cover', patch: { title: 'AI Cover of Adele' }, expect: 'ai' },
    { name: 'title: Suno song', patch: { title: 'Midnight Drive (Suno)' }, expect: 'ai' },
    { name: 'title: made with Udio', patch: { title: 'Made with Udio' }, expect: 'ai' },
    { name: 'neutral title', patch: { title: 'Some Song' }, expect: 'unverified' },
    { name: 'non-music category only', patch: { title: 'Some Song', isMusicCategory: false }, expect: 'unverified' },
    { name: 'human credits', patch: { title: 'Live Session', description: 'Written by A. Artist. Mixed by B. Engineer.' }, expect: 'human' },
  ];

  let failures = 0;
  console.log('Heuristic cases');
  for (const testCase of cases) {
    const verdict = buildHeuristicVerdict({ ...base, ...testCase.patch }, settings);
    const ok = verdict.label === testCase.expect;
    if (!ok) failures += 1;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${testCase.name.padEnd(30)} ${verdict.label.padEnd(10)} ` +
        `${String(verdict.aiScore).padStart(3)}  ${(verdict.confidence * 100).toFixed(0)}%`,
    );
  }

  const model = (label, aiScore, confidence) => ({    ...base,
    label,
    aiScore,
    confidence,
    summary: '',
    reasons: [],
    evidence: [],
    source: 'on-device',
    analyzedAt: Date.now(),
    audioAnalyzed: false,
  });

  const reputationCases = [
    { name: 'channel: 3 prior AI', rep: { ai: 3, human: 0, lastAt: Date.now() }, expect: 'ai' },
    { name: 'channel: 2 prior AI', rep: { ai: 2, human: 0, lastAt: Date.now() }, expect: 'uncertain' },
    { name: 'channel: 4 prior human', rep: { ai: 0, human: 4, lastAt: Date.now() }, expect: 'human' },
  ];

  console.log('\nChannel reputation cases');
  for (const testCase of reputationCases) {
    const verdict = buildHeuristicVerdict(
      { ...base, title: 'Some Song' },
      settings,
      undefined,
      null,
      testCase.rep,
    );
    const ok = verdict.label === testCase.expect;
    if (!ok) failures += 1;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${testCase.name.padEnd(30)} ${verdict.label.padEnd(10)} ` +
        `${String(verdict.aiScore).padStart(3)}  ${(verdict.confidence * 100).toFixed(0)}%`,
    );
  }

  const knownCases = [
    { name: 'known video: AI', known: { video: { label: 'ai' }, channel: null }, expect: 'ai' },
    {
      name: 'known video: AI, non-music',
      patch: { isMusicCategory: false },
      known: { video: { label: 'ai' }, channel: null },
      expect: 'ai',
    },
    { name: 'known channel: AI', known: { video: null, channel: { label: 'ai' } }, expect: 'ai' },
    { name: 'known video: human', known: { video: { label: 'human' }, channel: null }, expect: 'human' },
    { name: 'known channel: human', known: { video: null, channel: { label: 'human' } }, expect: 'human' },
  ];

  console.log('\nShared-list cases');
  for (const testCase of knownCases) {
    const verdict = buildHeuristicVerdict(
      { ...base, title: 'Some Song', ...testCase.patch },
      settings,
      undefined,
      null,
      null,
      testCase.known,
    );
    const ok = verdict.label === testCase.expect;
    if (!ok) failures += 1;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${testCase.name.padEnd(30)} ${verdict.label.padEnd(10)} ` +
        `${String(verdict.aiScore).padStart(3)}  ${(verdict.confidence * 100).toFixed(0)}%`,
    );
  }

  const mergeCases = [
    {
      name: 'disclosure + uncertain model',
      base: { description: 'This track was made with Suno AI.' },
      model: model('uncertain', 50, 0.5),
      expect: 'ai',
    },
    {
      name: 'disclosure + human model',
      base: { description: 'This track was made with Suno AI.' },
      model: model('human', 20, 0.8),
      expect: 'ai',
    },
    {
      name: 'neutral + strong AI model',
      base: { title: 'Some Song' },
      model: model('ai', 80, 0.8),
      expect: 'ai',
    },
  ];

  console.log('\nMerge cases');
  for (const testCase of mergeCases) {
    const heuristic = buildHeuristicVerdict({ ...base, ...testCase.base }, settings);
    const verdict = mergeVerdicts(heuristic, testCase.model, settings);
    const ok = verdict.label === testCase.expect;
    if (!ok) failures += 1;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${testCase.name.padEnd(30)} ${verdict.label.padEnd(10)} ` +
        `${String(verdict.aiScore).padStart(3)}  ${(verdict.confidence * 100).toFixed(0)}%`,
    );
  }

  console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`}`);
  process.exitCode = failures === 0 ? 0 : 1;
} finally {
  await rm(outdir, { recursive: true, force: true });
}
