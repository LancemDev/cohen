/* eslint-disable */
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");

const SEAM_API_KEY = defineSecret("SEAM_API_KEY");
const SEAM_API_BASE = "https://seam.interspacemusic.com";

/**
 * Firebase Cloud Function proxy for SEAM. The extension never sees the SEAM
 * API key. Set it with `firebase functions:secrets:set SEAM_API_KEY`.
 */
exports.seamScan = onRequest(
  {
    region: "us-central1",
    secrets: [SEAM_API_KEY],
    cors: true,
    timeoutSeconds: 120,
    memory: "512MiB",
    // Enable once your extension has App Check working in the service worker:
    // enforceAppCheck: true,
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: { code: "method_not_allowed", message: "POST only" } });
      return;
    }

    const apiKey = SEAM_API_KEY.value();
    if (!apiKey) {
      res.status(500).json({ error: { code: "missing_secret", message: "SEAM_API_KEY is not set" } });
      return;
    }

    const { audioBase64, mimeType, reference, uploader, bucket } = req.body || {};
    if (typeof audioBase64 !== "string" || audioBase64.length < 16) {
      res.status(400).json({ error: { code: "invalid_field", message: "audioBase64 is required" } });
      return;
    }

    try {
      const bytes = Buffer.from(audioBase64, "base64");
      const ext = extensionForMime(mimeType || "audio/wav");
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: mimeType || "audio/wav" }), `cohen.${ext}`);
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
        logger.error("SEAM scan creation failed", created.status, createdJson);
        res.status(created.status === 401 || created.status === 402 ? created.status : 502).json({
          error: createdJson?.error || { code: "seam_create_failed", message: "SEAM scan creation failed" },
        });
        return;
      }

      const scan = await waitForScan(apiKey, createdJson.id);
      res.json(scan);
    } catch (err) {
      logger.error("SEAM proxy error", err);
      res.status(502).json({ error: { code: "seam_proxy_failed", message: String(err?.message || err) } });
    }
  },
);

async function waitForScan(apiKey, id) {
  // Most scans finish in a few seconds; keep within the 120s function timeout.
  for (let attempt = 0; attempt < 45; attempt += 1) {
    await sleep(1000);
    const r = await fetch(`${SEAM_API_BASE}/v1/scans/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const scan = await r.json().catch(() => null);
    if (!r.ok) {
      return { id, status: "failed", error: scan?.error || { code: "seam_status_failed", message: `SEAM ${r.status}` } };
    }
    if (scan?.status === "done" || scan?.status === "failed") return scan;
  }
  return { id, status: "failed", error: { code: "scan_timeout", message: "SEAM scan timed out" } };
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
