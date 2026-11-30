/**
 * Free no-Blaze alternative to functions/seamScan.
 * Deploy on Cloudflare Workers free tier. Store SEAM_API_KEY as a Worker secret.
 */

const SEAM_API_BASE = "https://seam.interspacemusic.com";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "POST") return json({ error: { code: "method_not_allowed", message: "POST only" } }, 405);

    const apiKey = env.SEAM_API_KEY;
    if (!apiKey) return json({ error: { code: "missing_secret", message: "SEAM_API_KEY is not set" } }, 500);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: { code: "invalid_field", message: "JSON body required" } }, 400);
    }

    const { audioBase64, mimeType, reference, uploader, bucket } = body || {};
    if (typeof audioBase64 !== "string" || audioBase64.length < 16) {
      return json({ error: { code: "invalid_field", message: "audioBase64 is required" } }, 400);
    }

    try {
      const bytes = base64ToBytes(audioBase64);
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: mimeType || "audio/wav" }), `cohen.${extensionForMime(mimeType || "audio/wav")}`);
      if (reference) form.append("reference", String(reference).slice(0, 200));
      if (uploader) form.append("uploader", String(uploader).slice(0, 120));
      if (bucket) form.append("bucket", String(bucket));

      const created = await fetch(`${SEAM_API_BASE}/v1/scans`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Idempotency-Key": idempotencyKey(reference, bytes.length),
        },
        body: form,
      });
      const createdJson = await created.json().catch(() => null);
      if (!created.ok || !createdJson?.id) {
        return json({ error: createdJson?.error || { code: "seam_create_failed", message: "SEAM scan creation failed" } }, created.status === 401 || created.status === 402 ? created.status : 502);
      }

      const scan = await waitForScan(apiKey, createdJson.id);
      return json(scan);
    } catch (err) {
      return json({ error: { code: "seam_proxy_failed", message: String(err?.message || err) } }, 502);
    }
  },
};

async function waitForScan(apiKey, id) {
  for (let attempt = 0; attempt < 45; attempt += 1) {
    await sleep(1000);
    const r = await fetch(`${SEAM_API_BASE}/v1/scans/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const scan = await r.json().catch(() => null);
    if (!r.ok) return { id, status: "failed", error: scan?.error || { code: "seam_status_failed", message: `SEAM ${r.status}` } };
    if (scan?.status === "done" || scan?.status === "failed") return scan;
  }
  return { id, status: "failed", error: { code: "scan_timeout", message: "SEAM scan timed out" } };
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function extensionForMime(mimeType) {
  if (mimeType.includes("flac")) return "flac";
  if (mimeType.includes("mpeg") || mimeType.includes("mp3")) return "mp3";
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("opus")) return "opus";
  if (mimeType.includes("mp4") || mimeType.includes("m4a")) return "m4a";
  if (mimeType.includes("aiff")) return "aiff";
  return "wav";
}

function idempotencyKey(reference, byteLength) {
  return `cohen-${reference || "track"}-${byteLength}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 80);
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { ...CORS, "content-type": "application/json" } });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
