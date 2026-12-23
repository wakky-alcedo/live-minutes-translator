/* LLM connection layer. One translate() for the queue; everything model-specific lives
   in a profile (config/llm.profiles.json) and its prompt templates (config/prompts/).

   Modes:
     chat-single  one OpenAI-compatible /v1/chat/completions call per target language
     chat-json    one call that returns {"en": "...", "zh": "..."} (JSON schema constrained)
     completion   one raw /completion call per target language (for prompt formats that
                  need special tokens)
     google-v2    Google Cloud Translation Basic (v2), one call per target language; sends the
                  text to Google (not local). Key from GOOGLE_TRANSLATE_API_KEY.
   Environment overrides: LLM_PROFILE, LLM_BASE_URL, LLM_MODEL, LLM_PROFILES_FILE, LLM_TIMEOUT_MS,
   LLM_WARMUP_MS.
   LLM_PROFILE=fake answers "[en] text" without a model (for development and tests).      */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { cleanLine, acceptable, extractJson } from "./parse.mjs";
import { split, join } from "./split.mjs";

export const LANG_NAMES = {
  ja: { en: "Japanese", zh: "日语", native: "日本語" },
  en: { en: "English", zh: "英语", native: "English" },
  zh: { en: "Simplified Chinese", zh: "简体中文", native: "简体中文" },
};
const KIND_WORD = { p: "a sentence", h1: "a heading", h2: "a heading", h3: "a heading", ul: "a list item", ol: "a list item", task: "a list item", quote: "a quotation" };

export function loadProfile(cfgRoot, env = process.env) {
  const file = resolve(cfgRoot, env.LLM_PROFILES_FILE || "config/llm.profiles.json");
  const all = JSON.parse(readFileSync(file, "utf8"));
  const name = (env.LLM_PROFILE || all.default || "").trim();
  if (name === "fake") return { name, mode: "fake" };
  const p = all.profiles?.[name];
  if (!p) throw new Error(`LLM profile "${name}" not found in ${file}`);
  const dir = dirname(file);
  const read = k => (p[k + "_file"] ? readFileSync(resolve(dir, p[k + "_file"]), "utf8").replace(/\s+$/, "") : p[k]);
  return {
    name,
    ...p,
    system: read("system"),
    user: read("user"),
    prompt: read("prompt"),
    // LLM_BASE_URL points at the local llama-server; a cloud API keeps its own URL
    baseUrl: ((p.mode === "google-v2" ? env.GOOGLE_TRANSLATE_BASE_URL : env.LLM_BASE_URL) || p.base_url || "http://127.0.0.1:8080").replace(/\/+$/, ""),
    model: env.LLM_MODEL || p.model || "",
    timeoutMs: Number(env.LLM_TIMEOUT_MS) || p.timeout_ms || 60_000,
    warmupMs: Number(env.LLM_WARMUP_MS) || p.warmup_ms || 300_000,
  };
}

/* {name} placeholders, {?name}...{/name} blocks kept only when name is non-empty.
   Single pass, so text inside a value is never treated as a placeholder. */
export function fill(tpl, vars) {
  if (typeof tpl !== "string") return tpl;
  return tpl.replace(/\{\?([a-z_]+)\}([\s\S]*?)\{\/\1\}|\{([a-z_]+)\}/g, (m, cond, inner, name) => {
    if (cond) return vars[cond] ? fill(inner, vars) : "";
    return name in vars ? String(vars[name]) : m;
  });
}
const fillDeep = (v, vars) => typeof v === "string" ? fill(v, vars)
  : Array.isArray(v) ? v.map(x => fillDeep(x, vars))
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fillDeep(x, vars)])) : v;

function varsFor(p, { src, tgt, targets, body, kind, context }) {
  const code = l => (p.lang_codes && p.lang_codes[l]) || l;
  const v = {
    src, src_code: code(src), src_name: LANG_NAMES[src].en, src_name_zh: LANG_NAMES[src].zh,
    text: body, kind_word: KIND_WORD[kind] || "a sentence",
    context: context.join("\n"), no_context: context.length ? "" : "1",
    context_bar: context.map(c => "| " + c).join("\n"),
  };
  if (tgt) Object.assign(v, { tgt, tgt_code: code(tgt), tgt_name: LANG_NAMES[tgt].en, tgt_name_zh: LANG_NAMES[tgt].zh });
  if (targets) Object.assign(v, {
    targets_names: targets.map(t => `${LANG_NAMES[t].en} (${t})`).join(" and "),
    json_shape: "{" + targets.map(t => `"${t}": "..."`).join(", ") + "}",
  });
  return v;
}

const err = code => Object.assign(new Error(code), { code, llm: true });

/* POST, JSON answer. With onDelta the answer is read as a stream (server-sent events) and
   onDelta gets the text so far. The timeout restarts with every piece that arrives, so a slow
   but working model is not cut off; it only ends a request that has gone silent.
   signal: the caller no longer needs the answer (the line was edited) -> code "aborted" */
async function post(p, path, body, { onDelta = null, signal = null } = {}) {
  const ac = new AbortController();
  let timer = 0;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(), p.timeoutMs); };
  alive();
  if (signal?.aborted) { clearTimeout(timer); throw err("aborted"); }
  const stop = () => ac.abort();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const res = await fetch(p.baseUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(p.api_key_env && process.env[p.api_key_env] ? { authorization: "Bearer " + process.env[p.api_key_env] } : {}) },
      body: JSON.stringify(onDelta ? { ...body, stream: true } : body),
      signal: ac.signal,
    });
    if (!res.ok) throw err(res.status === 408 || res.status === 504 ? "timeout" : "unavailable");
    if (!onDelta || !/event-stream/.test(res.headers.get("content-type") || "")) return await res.json();
    const dec = new TextDecoder();
    let buf = "", text = "", finish = null, done = false;
    for await (const chunk of res.body) {
      alive();
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const l of lines) {
        if (!l.startsWith("data:")) continue;
        const data = l.slice(5).trim();
        if (data === "[DONE]") { done = true; continue; }
        const j = JSON.parse(data);
        if (j.error) throw err("unavailable");
        const c = j.choices?.[0];
        if (c?.finish_reason) finish = c.finish_reason;
        if (c?.delta?.content) { text += c.delta.content; onDelta(text); }
      }
    }
    if (!done && !finish) throw err("unavailable");       // cut off in the middle
    return { choices: [{ message: { content: text }, finish_reason: finish }] };
  } catch (e) {
    if (e && e.llm) throw e;
    throw err(signal?.aborted ? "aborted" : ac.signal.aborted ? "timeout" : "unavailable");
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", stop); }
}

const maxTokens = (p, chars) => Math.min(p.max_tokens || 512, 48 + 3 * chars);
/* "<|plamo:" and the like are the model's own markup: typed text must not reach it as such */
const safe = s => s.replace(/<\|(?=[a-z_]+[:|])/gi, "<| ");

async function chatOnce(p, vars, chars, { extra = {}, ...io } = {}) {
  const messages = [];
  const v = { ...vars, text: safe(vars.text), context: safe(vars.context), context_bar: safe(vars.context_bar) };
  const sys = fill(p.system, v);
  if (sys && sys.trim()) messages.push({ role: "system", content: sys });
  messages.push({ role: "user", content: fill(p.user, v) });
  const r = await post(p, "/v1/chat/completions", {
    ...(p.model ? { model: p.model } : {}),
    messages, stream: false, max_tokens: maxTokens(p, chars),
    ...fillDeep(p.params || {}, v), ...extra,
  }, io);
  const c = r?.choices?.[0];
  return { text: c?.message?.content ?? "", truncated: c?.finish_reason === "length" };
}

/* Google Cloud Translation, Basic (v2). Neural MT: no prompt, no context lines.
   The key comes from the environment variable named by key_env and is sent as ?key=
   (never logged: errors carry only a code). */
async function googleOnce(p, vars, chars, { signal } = {}) {
  const key = process.env[p.key_env || "GOOGLE_TRANSLATE_API_KEY"] || "";
  if (!key) throw err("unavailable");
  const r = await post(p, "/language/translate/v2?key=" + encodeURIComponent(key), {
    q: [vars.text], source: vars.src_code, target: vars.tgt_code, format: "text",
  }, { signal });
  const t = r?.data?.translations?.[0]?.translatedText;
  return { text: typeof t === "string" ? t : "", truncated: false };
}

async function completionOnce(p, vars, chars, { signal } = {}) {
  const r = await post(p, "/completion", {
    prompt: fill(p.prompt, vars), n_predict: maxTokens(p, chars), stream: false,
    cache_prompt: true, ...fillDeep(p.params || {}, vars),
  }, { signal });
  return { text: r?.content ?? "", truncated: !!r?.truncated || r?.stop_type === "limit" };
}

export function makeProfileTranslator(p) {
  if (p.mode === "fake") {
    return { profile: p, warmup: async () => true, async translate({ targets, body }) {
      await new Promise(r => setTimeout(r, Number(process.env.FAKE_LLM_MS) || 300));
      return Object.fromEntries(targets.map(t => [t, `[${t}] ${body}`]));
    } };
  }
  /* the lines before are only a hint: the ends of the nearest ones, kept short. A long line sent
     along whole costs more time than the translation itself and can derail a small model */
  const CONTEXT_LINE = 80, CONTEXT_ALL = 200;
  function shortContext(lines) {
    const out = [];
    let left = CONTEXT_ALL;
    for (const l of lines.toReversed()) {
      const s = l.length > CONTEXT_LINE ? "…" + l.slice(-CONTEXT_LINE).replace(/^.{0,40}?[。！？.!?]\s*(?=.)/, "") : l;
      if (s.length > left) break;
      out.unshift(s); left -= s.length;
    }
    return out;
  }
  /* one piece of a line; an unusable answer is tried once more without the context lines */
  async function piece(job, tgt, body, context, once, onText) {
    for (const ctx of context.length ? [context, []] : [context]) {
      const io = { signal: job.signal, onDelta: onText && (t => onText(cleanLine(t, body) || "")) };
      const { text, truncated } = await once(p, varsFor(p, { ...job, body, context: ctx, tgt }), body.length, io);
      const line = cleanLine(text, body);
      if (!truncated && acceptable(line, body, { tgt })) return line;
    }
    throw err("invalid_output");
  }
  async function lineInto(job, tgt, once) {
    const parts = p.mode === "google-v2" ? [{ text: job.body }] : split(job.body);
    const done = [];
    let before = shortContext(job.context);
    for (const x of parts) {
      if (x.lit !== undefined || !/[\p{L}\p{N}]/u.test(x.text)) { done.push({ lit: x.lit ?? x.text }); continue; }
      const show = job.onPartial && (t => job.onPartial(tgt, join([...done, { out: t }], tgt)));
      done.push({ out: await piece(job, tgt, x.text, before, once, show) });
      before = shortContext([x.text]);                                  // the next piece reads on from this one
    }
    return join(done, tgt);
  }
  async function perTarget(job, once) {
    const out = {};
    let firstErr = null;
    for (const tgt of job.targets) {
      try { out[tgt] = await lineInto(job, tgt, once); }
      catch (e) { firstErr ||= e; if (e?.code === "aborted") break; }
    }
    if (!Object.keys(out).length) throw firstErr || err("invalid_output");
    if (firstErr) Object.defineProperty(out, "error", { value: firstErr });   // partial: not enumerable, not a language
    return out;
  }
  async function asJson(job) {
    const vars = varsFor(p, job);
    const schema = {
      type: "object", additionalProperties: false, required: job.targets,
      properties: Object.fromEntries(job.targets.map(t => [t, { type: "string" }])),
    };
    const extra = p.json_schema === false ? {} : { response_format: { type: "json_schema", json_schema: { name: "translation", strict: true, schema } } };
    const { text } = await chatOnce(p, vars, job.body.length * 2, { extra, signal: job.signal });   // room for two languages
    const obj = extractJson(text);
    if (!obj) throw err("invalid_output");
    const out = {};
    for (const t of job.targets) {
      const line = cleanLine(obj[t], job.body);
      if (acceptable(line, job.body, { tgt: t })) out[t] = line;
    }
    if (!Object.keys(out).length) throw err("invalid_output");
    return out;
  }
  const run = { "chat-single": j => perTarget(j, chatOnce), "completion": j => perTarget(j, completionOnce), "chat-json": asJson,
    "google-v2": j => perTarget(j, googleOnce) }[p.mode];
  if (!run) throw new Error(`unknown LLM mode "${p.mode}"`);

  /* Load the model before the first real line: llama-server loads it on the first request,
     which can take longer than the per-line timeout (about a minute for 2B on the deskmini VM).
     Retries while the LLM server is still starting, up to warmupMs in total. */
  async function warmup({ warmupMs = p.warmupMs, log = () => {} } = {}) {
    const t0 = Date.now(), deadline = t0 + warmupMs;
    const job = { src: "ja", targets: ["en"], body: "こんにちは", kind: "p", context: [] };
    for (let n = 1; ; n++) {
      const left = deadline - Date.now();
      try {
        await makeProfileTranslator({ ...p, timeoutMs: Math.max(1000, left) }).translate(job);
        log({ ev: "llm_warm", ms: Date.now() - t0, tries: n });
        return true;
      } catch (e) {
        if (e?.code === "invalid_output") { log({ ev: "llm_warm", ms: Date.now() - t0, tries: n }); return true; }  // loaded; the reply just was not usable
        if (Date.now() + 3000 >= deadline) { log({ ev: "llm_warm_failed", ms: Date.now() - t0, code: e?.code || "error" }); return false; }
        await new Promise(r => setTimeout(r, 3000));
      }
    }
  }
  return { profile: p, batch: p.mode === "chat-json", translate: run, warmup };
}

export async function makeTranslator(cfg, log = () => {}) {
  const p = loadProfile(cfg.root);
  log({ ev: "llm_profile", profile: p.name, mode: p.mode, base: p.baseUrl });
  return makeProfileTranslator(p);
}
