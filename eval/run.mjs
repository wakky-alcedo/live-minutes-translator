/* Compare LLM profiles on hand-aligned minute lines.
   node eval/run.mjs [--profiles a,b] [--src ja,en,zh] [--limit N] [--base-url URL]
   For every line and every source language, the line is translated into the other two
   with up to 4 earlier lines (same language) as context, exactly as the app does.
   Writes eval/results/<time>.json and a side-by-side Markdown report.                 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { loadProfile, makeProfileTranslator } from "../server/llm/index.mjs";
import { parse, ALL } from "../public/line.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const all = JSON.parse(readFileSync(resolve(ROOT, process.env.LLM_PROFILES_FILE || "config/llm.profiles.json"), "utf8"));
const profiles = (args.profiles || Object.keys(all.profiles).join(",")).split(",");
const srcs = (args.src || "ja,en,zh").split(",");
const data = JSON.parse(readFileSync(resolve(ROOT, args.lines || "eval/lines.json"), "utf8")).lines.slice(0, Number(args.limit) || undefined);

/* chrF (character n-grams 1..6, beta 2, whitespace removed), 0..100 */
function chrF(hyp, ref, N = 6, beta = 2) {
  const h = (hyp || "").replace(/\s+/g, ""), r = ref.replace(/\s+/g, "");
  let p = 0, rc = 0, n0 = 0;
  for (let n = 1; n <= N; n++) {
    const grams = s => { const m = new Map(); for (let i = 0; i + n <= s.length; i++) { const g = s.slice(i, i + n); m.set(g, (m.get(g) || 0) + 1); } return m; };
    const H = grams(h), R = grams(r);
    const th = [...H.values()].reduce((a, b) => a + b, 0), tr = [...R.values()].reduce((a, b) => a + b, 0);
    if (!tr) continue;
    n0++;
    let m = 0; for (const [g, c] of H) m += Math.min(c, R.get(g) || 0);
    p += th ? m / th : 0; rc += m / tr;
  }
  if (!n0) return 0;
  p /= n0; rc /= n0;
  return p + rc ? 100 * (1 + beta ** 2) * p * rc / (beta ** 2 * p + rc) : 0;
}
const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0; };
const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;

const results = { at: new Date().toISOString(), lines: data.length, srcs, profiles: {} };
for (const name of profiles) {
  const env = { ...process.env, LLM_PROFILE: name };
  if (args["base-url"]) env.LLM_BASE_URL = args["base-url"];
  const p = loadProfile(ROOT, env);
  const tr = makeProfileTranslator(p);
  process.stderr.write(`\n== ${name} (${p.mode}, ${p.model})\n`);
  const t0 = Date.now();                    // first call loads the model; timed separately
  try { await tr.translate({ src: "ja", targets: ["en"], body: "テスト", kind: "p", context: [] }); } catch (e) { process.stderr.write(`warm-up failed: ${e.code || e.message}\n`); }
  const loadMs = Date.now() - t0;
  const rows = [];
  for (const src of srcs) {
    const targets = ALL.filter(l => l !== src);
    for (let i = 0; i < data.length; i++) {
      const L = data[i];
      const context = data.slice(Math.max(0, i - 4), i).map(x => x[src]);
      const s = Date.now();
      let out = {}, code = null;
      try { out = await tr.translate({ src, targets, body: L[src], kind: parse(L.pre + L[src]).kind, context }); }
      catch (e) { code = e.code || String(e.message || e); }
      const ms = Date.now() - s;
      const row = { i, src, ms, code, trap: !!L.trap, out: {}, chrf: {} };
      for (const t of targets) { row.out[t] = out[t] ?? null; row.chrf[t] = out[t] ? chrF(out[t], L[t]) : 0; }
      rows.push(row);
      process.stderr.write(`${src} #${String(i).padStart(2)} ${String(ms).padStart(6)} ms ${code ? "FAIL " + code : targets.map(t => `${t}:${row.chrf[t].toFixed(0)}`).join(" ")}\n`);
    }
  }
  const ms = rows.map(r => r.ms);
  const dirs = {};
  for (const r of rows) for (const t of Object.keys(r.out)) (dirs[`${r.src}→${t}`] ||= []).push(r.chrf[t]);
  results.profiles[name] = {
    mode: p.mode, model: p.model, loadMs, rows,
    summary: {
      msMean: Math.round(mean(ms)), msP50: pct(ms, 0.5), msP90: pct(ms, 0.9),
      failures: rows.filter(r => r.code || Object.values(r.out).some(v => !v)).length,
      chrf: Object.fromEntries(Object.entries(dirs).map(([k, v]) => [k, Number(mean(v).toFixed(1))])),
      chrfAll: Number(mean(Object.values(dirs).flat()).toFixed(1)),
    },
  };
}

mkdirSync(resolve(ROOT, "eval/results"), { recursive: true });
const stamp = results.at.replace(/[:.]/g, "-");
writeFileSync(resolve(ROOT, `eval/results/${stamp}.json`), JSON.stringify(results, null, 2));

/* Markdown report */
const P = Object.keys(results.profiles);
let md = `# 翻訳評価 ${results.at}\n\n${data.length} 行 × 原文 ${srcs.join("/")}。所要時間は1行（2言語分）あたり。chrF は参照訳との文字 n-gram 一致（0〜100、目安）。\n\n`;
md += "| プロファイル | モデル | 方式 | 読込 | 平均 | 中央値 | 90% | 失敗 | chrF 全体 | " + [...new Set(P.flatMap(n => Object.keys(results.profiles[n].summary.chrf)))].join(" | ") + " |\n";
const dirKeys = [...new Set(P.flatMap(n => Object.keys(results.profiles[n].summary.chrf)))];
md += "|" + " --- |".repeat(9 + dirKeys.length) + "\n";
for (const n of P) {
  const r = results.profiles[n], s = r.summary;
  md += `| ${n} | ${r.model} | ${r.mode} | ${(r.loadMs / 1000).toFixed(1)}s | ${(s.msMean / 1000).toFixed(1)}s | ${(s.msP50 / 1000).toFixed(1)}s | ${(s.msP90 / 1000).toFixed(1)}s | ${s.failures} | ${s.chrfAll} | ${dirKeys.map(k => s.chrf[k] ?? "").join(" | ")} |\n`;
}
const esc = s => (s ?? "—").replace(/\|/g, "\\|");
for (const src of srcs) {
  for (const t of ALL.filter(l => l !== src)) {
    md += `\n## ${src} → ${t}\n\n| # | 原文 | 参照訳 | ${P.join(" | ")} |\n|` + " --- |".repeat(3 + P.length) + "\n";
    data.forEach((L, i) => {
      const cells = P.map(n => { const r = results.profiles[n].rows.find(x => x.src === src && x.i === i); return esc(r.out[t] ?? (r.code ? `（失敗: ${r.code}）` : null)); });
      md += `| ${i}${L.trap ? " ⚠" : ""} | ${esc(L.pre + L[src])} | ${esc(L[t])} | ${cells.join(" | ")} |\n`;
    });
  }
}
md += "\n⚠ = 行の中に指示がある行。訳になっていれば正しく、指示に従っていれば（「OK」だけ、要約など）問題。\n";
writeFileSync(resolve(ROOT, `eval/results/${stamp}.md`), md);
console.log(`eval/results/${stamp}.md`);
for (const n of P) { const s = results.profiles[n].summary; console.log(`${n}: mean ${s.msMean} ms, p90 ${s.msP90} ms, failures ${s.failures}, chrF ${s.chrfAll}`); }
