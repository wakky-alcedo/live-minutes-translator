/* Pasted images, stored as files under <dataDir>/img, named by the SHA-256 of their bytes.
   - Only PNG, JPEG, GIF and WebP (checked by their first bytes, not by what the browser says).
     No SVG: it can carry scripts.
   - A line refers to an image as  ![](img/<sha256>.<ext>)  (see public/line.mjs).
   - Files no line refers to are removed after a grace period (a paste in flight is not lost). */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { ALL, IMG_NAME_RE, imageOf, textOf } from "../public/line.mjs";

export const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/* kind of image from its first bytes, or null */
export function sniff(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("latin1"))) return "gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return null;
}

export function openImages(dataDir, { maxBytes = 5 * 1024 * 1024, maxTotalBytes = 2048 * 1024 * 1024, ratePerMin = 30, graceMs = 10 * 60_000 } = {}) {
  const dir = dataDir === ":memory:" ? null : join(dataDir, "img");
  const mem = new Map();                      // tests with an in-memory store: name -> Buffer
  if (dir) mkdirSync(dir, { recursive: true });
  let total = 0;
  if (dir) for (const f of readdirSync(dir)) if (IMG_NAME_RE.test(f)) { try { total += statSync(join(dir, f)).size; } catch {} }
  const buckets = new Map();

  function take(user) {
    const now = Date.now(), cap = ratePerMin;
    const b = buckets.get(user) || { tokens: cap, at: now };
    b.tokens = Math.min(cap, b.tokens + (now - b.at) * cap / 60_000);
    b.at = now;
    buckets.set(user, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /* -> {name} or {code} */
  async function put(buf, user) {
    if (!take(user)) return { code: "img_rate_limited" };
    if (buf.length > maxBytes) return { code: "img_too_big" };
    const ext = sniff(buf);
    if (!ext) return { code: "img_type" };
    const name = createHash("sha256").update(buf).digest("hex") + "." + ext;
    if (!dir) { if (!mem.has(name)) mem.set(name, buf); return { name, size: buf.length, ext }; }
    const file = join(dir, name);
    try { statSync(file); return { name, size: buf.length, ext }; } catch {}        // same bytes already stored
    if (total + buf.length > maxTotalBytes) return { code: "img_quota" };
    const tmp = join(dir, "." + randomBytes(6).toString("hex") + ".tmp");
    await writeFile(tmp, buf, { flag: "wx" });
    await rename(tmp, file);
    total += buf.length;
    return { name, size: buf.length, ext };
  }

  async function get(name) {
    if (!IMG_NAME_RE.test(name)) return null;
    if (!dir) return mem.get(name) || null;
    try { return await readFile(join(dir, name)); } catch { return null; }
  }

  /* remove files that no line refers to, once they are older than the grace period */
  function sweep(rows, { keep = new Set(), now = Date.now() } = {}) {
    const used = new Set(keep);
    for (const r of rows) for (const l of ALL) { const m = imageOf(textOf(r.d, l)); if (m) used.add(m); }
    let removed = 0;
    if (!dir) { for (const n of [...mem.keys()]) if (!used.has(n) && graceMs <= 0) { mem.delete(n); removed++; } return removed; }
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      let st; try { st = statSync(p); } catch { continue; }
      if (f.endsWith(".tmp") && now - st.mtimeMs > graceMs) { try { unlinkSync(p); } catch {} continue; }
      if (!IMG_NAME_RE.test(f) || used.has(f) || now - st.mtimeMs < graceMs) continue;
      try { unlinkSync(p); total -= st.size; removed++; } catch {}
    }
    return removed;
  }

  return { put, get, sweep, maxBytes, total: () => total };
}
