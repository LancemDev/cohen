import { decodeAudioBlob, extractAudioFeatures } from '../audio/features';
import { encodeWav } from '../audio/wav';
import type { AudioFeatures } from '../utils/types';

export interface AudioProbeResult {
  features: AudioFeatures;
  audioBase64?: string;
  mimeType?: string;
}

/**
 * Capture a short, speaker-silent sample of the current video's audio using
 * HTMLMediaElement.captureStream(). Unlike tabCapture this needs no extra
 * permission or popup gesture, and the captured stream is only decoded for
 * features (and optionally a short clip for cloud analysis) — it is never
 * routed to an output device.
 *
 * The playback gate mutes the element; captureStream reads the decoded media,
 * so the probe still sees audio while the user hears nothing.
 */
export async function probeAudio(
  durationMs = 3500,
  includeClip = false,
): Promise<AudioProbeResult | null> {
  const video = await waitForPlayingVideo(1500);
  if (!video) return null;

  const capture = (video as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream;
  if (typeof capture !== 'function') return null;

  let stream: MediaStream | null = null;
  try {
    const full = capture.call(video);
    const audioTracks = full.getAudioTracks();
    if (audioTracks.length === 0) return null;

    // Audio only: stop the video track and never connect this stream to an
    // AudioContext destination.
    stream = new MediaStream(audioTracks);

    const chosenMime = pickMimeType();
    const recorder = new MediaRecorder(stream, chosenMime ? { mimeType: chosenMime } : undefined);
    const chunks: BlobPart[] = [];
    const blob = await new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = () => reject(new Error('MediaRecorder error while probing audio'));
      recorder.onstop = () =>
        resolve(new Blob(chunks, { type: recorder.mimeType || chosenMime || 'audio/webm' }));
      recorder.start(250);
      setTimeout(() => {
        if (recorder.state !== 'inactive') recorder.stop();
      }, Math.max(1500, durationMs));
    });

    if (blob.size < 512) return null;
    const decoded = await decodeAudioBlob(blob);
    if (!decoded || decoded.duration < 0.4) return null;

    const features = extractAudioFeatures(decoded);

    // The element may have been muted for the gate, but captureStream should
    // still return decoded audio. If everything is silent, do not pretend the
    // sample is meaningful.
    if (features.rms < 0.0005 && features.peak < 0.002) return null;

    if (!includeClip) return { features };

    // Downsample to 16 kHz mono before upload. Ten seconds at 48 kHz stereo is
    // roughly 1.9 MB; at 16 kHz mono it is about 320 KB, and Gemini's audio
    // classifier is just as accurate on the smaller clip.
    const wavBuffer = await resampleTo16k(decoded).catch(() => decoded);
    const wav = encodeWav(wavBuffer, { mono: true, maxSeconds: 10 });
    return {
      features,
      audioBase64: await blobToBase64(wav),
      mimeType: 'audio/wav',
    };
  } catch {
    return null;
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
  }
}

async function waitForPlayingVideo(timeoutMs: number): Promise<HTMLVideoElement | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (document.querySelector('.ad-showing')) return null;
    const video = document.querySelector<HTMLVideoElement>('video.html5-main-video, video');
    if (video && video.readyState >= 2 && !video.paused && video.currentTime > 0.05) return video;
    await sleep(120);
  }
  return null;
}

function pickMimeType(): string | undefined {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  return candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate));
}

async function resampleTo16k(buffer: AudioBuffer, sampleRate = 16000): Promise<AudioBuffer> {
  if (buffer.sampleRate === sampleRate) return buffer;
  const length = Math.max(1, Math.ceil(buffer.duration * sampleRate));
  const context = new OfflineAudioContext(1, length, sampleRate);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start();
  return context.startRendering();
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read audio clip'));
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(blob);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
