/* MCP server (Model Context Protocol, Streamable HTTP, stateless JSON responses).
   POST /mcp with one JSON-RPC message; Authorization: Bearer <MCP_TOKEN>.
   Edits go through the hub like a browser's: everyone sees them at once, they are translated, and the
   version history names the editor MCP_NAME.                                                         */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ALL, LANGS, textOf, verOf, lineOf, imageOf } from "../public/line.mjs";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
const lineId = () => [...randomBytes(16)].map(b => ALNUM[b % 36]).join("");
const LANG = { type: "string", enum: ALL, description: "ja = Japanese, en = English, zh = Simplified Chinese" };

const TOOLS = [
  { name: "list_documents", description: "List the minutes documents (newest first) with their tabs and line counts.",
    inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "read_document", description: "Read a document (or one tab) as Markdown in one language. With with_ids, every line starts with its line id (L:<id>), needed by update_line, delete_lines and add_lines(after). Lines whose translation is not ready are shown in their original language and marked.",
    inputSchema: { type: "object", properties: { doc: { type: "string" }, tab: { type: "string", description: "only this tab" }, lang: { ...LANG, default: "ja" }, with_ids: { type: "boolean", default: false } }, required: ["doc"] },
    annotations: { readOnlyHint: true } },
  { name: "search", description: "Find lines containing a text in any language, across all documents.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 30 } }, required: ["query"] },
    annotations: { readOnlyHint: true } },
  { name: "add_lines", description: "Add lines (Markdown, one line each: '# ', '## ', '- ', '1. ', '> ', **bold** …) written in `lang`; they are translated into the other two languages. Appended at the end of the tab, or after the line `after` (or at the top with after = \"start\").",
    inputSchema: { type: "object", properties: { tab: { type: "string" }, lang: LANG, lines: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 200 }, after: { type: "string" } }, required: ["tab", "lang", "lines"] } },
  { name: "update_line", description: "Replace the text of one line, written in `lang` (it becomes the original and is translated again). An empty text deletes the line.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, lang: LANG, text: { type: "string" } }, required: ["id", "lang", "text"] } },
  { name: "delete_lines", description: "Delete lines by id. The version history keeps the previous state.",
    inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 500 } }, required: ["ids"] },
    annotations: { destructiveHint: true } },
  { name: "create_document", description: "Create a document with one tab. Returns its id and the tab id.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, tab_title: { type: "string" } }, required: ["title"] } },
  { name: "add_tab", description: "Add a tab to a document. Returns the tab id.",
    inputSchema: { type: "object", properties: { doc: { type: "string" }, title: { type: "string" } }, required: ["doc", "title"] } },
  { name: "list_versions", description: "List the saved versions of a document (newest first), with who edited.",
    inputSchema: { type: "object", properties: { doc: { type: "string" } }, required: ["doc"] }, annotations: { readOnlyHint: true } },
  { name: "save_version", description: "Save the document as it is now as a named version.",
    inputSchema: { type: "object", properties: { doc: { type: "string" }, label: { type: "string" } }, required: ["doc", "label"] } },
];

export function makeMcp({ store, hub, queue, name = "MCP", version = "0.1.0", log = () => {} }) {
  const me = hub.agent(name, "mcp");
  const fail = msg => { const e = new Error(msg); e.tool = true; throw e; };
  const liveDoc = id => { const d = store.doc(id); if (!d || d.deleted) fail(`no document ${id}`); return d; };
  const liveTab = id => { if (!store.liveTab(id)) fail(`no tab ${id}`); return store.tab(id); };
  const run = m => {
    const r = hub.exec(me, m);
    if (typeof r === "string") fail(`refused: ${r}`);
    return r?.data;
  };
  const state = (r, lang) => {
    if (imageOf(textOf(r.d, r.d.src))) return "";
    if (r.d.src === lang || verOf(r.d, lang) === r.d.ver) return "";
    const st = queue().status(r.id);
    return st.busy ? `translating from ${r.d.src}` : st.fail ? `translation failed (${st.fail.code}); original ${r.d.src}` : `waiting for translation; original ${r.d.src}`;
  };
  const shown = (r, lang) => textOf(r.d, lang) && verOf(r.d, lang) === r.d.ver ? lineOf(r.d, lang) : (r.d.pre || "") + textOf(r.d, r.d.src);

  const tools = {
    list_documents() {
      return store.docs().map(d => ({ id: d.id, title: d.title, updated: new Date(d.updated).toISOString(), lines: d.lines, tabs: d.tabs.map(t => ({ id: t.id, title: t.title, lines: store.countTab(t.id) })) }));
    },
    read_document({ doc, tab, lang = "ja", with_ids = false }) {
      const d = liveDoc(doc);
      if (!ALL.includes(lang)) fail("lang must be ja, en or zh");
      const tabs = store.tabsOf(doc).filter(t => !tab || t.id === tab);
      if (tab && !tabs.length) fail(`no tab ${tab} in this document`);
      let out = `# ${d.title}\n(document ${d.id}, ${LANGS[lang].label})\n`;
      for (const t of tabs) {
        out += `\n=== tab "${t.title}" (${t.id}) ===\n`;
        for (const r of store.list(t.id)) {
          const st = state(r, lang);
          out += (with_ids ? `L:${r.id}  ` : "") + shown(r, lang) + (st ? `   ⟨${st}⟩` : "") + "\n";
        }
      }
      return out;
    },
    search({ query, limit = 30 }) {
      const q = String(query || "").toLowerCase().trim();
      if (!q) fail("empty query");
      const hits = [];
      for (const d of store.docs()) for (const t of d.tabs) for (const r of store.list(t.id)) {
        const l = ALL.find(x => textOf(r.d, x).toLowerCase().includes(q));
        if (l) hits.push({ doc: d.id, doc_title: d.title, tab: t.id, tab_title: t.title, id: r.id, lang: l, text: lineOf(r.d, l) });
        if (hits.length >= Math.min(200, limit)) return hits;
      }
      return hits;
    },
    add_lines({ tab, lang, lines, after }) {
      liveTab(tab);
      if (!ALL.includes(lang)) fail("lang must be ja, en or zh");
      const texts = (Array.isArray(lines) ? lines : []).flatMap(s => String(s).replace(/\r\n?/g, "\n").split("\n")).filter(s => s.trim());
      if (!texts.length) fail("no lines");
      if (texts.length > 200) fail("at most 200 lines at a time");
      const rows = store.list(tab);
      let lo, hi;
      if (after === "start") { hi = rows[0]?.d.order ?? texts.length + 1; lo = hi - texts.length - 1; }
      else if (after) {
        const i = rows.findIndex(r => r.id === after);
        if (i < 0) fail(`no line ${after} in this tab`);
        lo = rows[i].d.order; hi = rows[i + 1]?.d.order ?? lo + texts.length + 1;
      } else { lo = rows.at(-1)?.d.order ?? 0; hi = lo + texts.length + 1; }
      const step = (hi - lo) / (texts.length + 1);
      return texts.map((text, k) => run({ t: "commit", id: lineId(), lang, text, order: lo + step * (k + 1), tab }).id);
    },
    update_line({ id, lang, text }) {
      const t = store.tabOf(id);
      if (!t || !store.liveTab(t)) fail(`no line ${id}`);
      if (!ALL.includes(lang)) fail("lang must be ja, en or zh");
      if (String(text).includes("\n")) fail("one line only; use add_lines for more");
      run({ t: "commit", id, lang, text: String(text) });
      return store.get(id) ? "updated" : "deleted";
    },
    delete_lines({ ids }) {
      let n = 0;
      for (const id of ids || []) { if (store.tabOf(id)) { run({ t: "delete", id }); n++; } }
      return { deleted: n };
    },
    create_document({ title, tab_title }) { return run({ t: "docNew", title, tabTitle: tab_title || "タブ 1" }); },
    add_tab({ doc, title }) { liveDoc(doc); return run({ t: "tabNew", doc, title }); },
    list_versions({ doc }) {
      if (!store.doc(doc)) fail(`no document ${doc}`);
      return store.versions(doc).slice(0, 50).map(v => ({ id: v.id, at: new Date(v.at).toISOString(), label: v.label || undefined, reason: v.reason, lines: v.lines, authors: v.authors }));
    },
    save_version({ doc, label }) { liveDoc(doc); return run({ t: "versionSave", doc, label }); },
  };

  async function rpc(msg) {
    const { id, method, params = {} } = msg;
    const ok = result => ({ jsonrpc: "2.0", id, result });
    const err = (code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
    switch (method) {
      case "initialize": {
        const want = params.protocolVersion;
        return ok({
          protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "live-minutes-translator", version },
          instructions: "Trilingual (Japanese / English / Simplified Chinese) live meeting minutes. Documents have tabs; tabs have lines of Markdown. A line written in one language is translated into the other two by the server. Inline formatting: **bold**, *italic*, ~~strike~~, `code`, [text](url), [text](#<line id>) (a link to a heading), ==highlight==, [text]{.red|orange|green|blue|purple} (text colour). Use list_documents first, then read_document (with_ids when you will edit).",
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: TOOLS });
      case "tools/call": {
        const f = tools[params.name];
        if (!f) return err(-32602, `unknown tool ${params.name}`);
        try {
          const r = await f(params.arguments || {});
          log({ ev: "mcp_tool", tool: params.name });
          return ok({ content: [{ type: "text", text: typeof r === "string" ? r : JSON.stringify(r, null, 1) }] });
        } catch (e) {
          if (!e.tool) log({ ev: "mcp_error", tool: params.name, err: String(e?.message || e) });
          return ok({ content: [{ type: "text", text: e.tool ? e.message : "server error" }], isError: true });
        }
      }
      default:
        return method?.startsWith("notifications/") ? null : err(-32601, `method not found: ${method}`);
    }
  }

  /* HTTP: the caller has already checked the token */
  async function handle(req, res) {
    const reply = (status, body, extra = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.method !== "POST") return reply(405, { error: "POST only" }, { allow: "POST" });
    const parts = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > 1_000_000) return reply(413, { error: "too large" }); parts.push(c); }
    let msg;
    try { msg = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { return reply(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map(rpc))).filter(Boolean);
      return out.length ? reply(200, out) : reply(202);
    }
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      if (msg && (msg.result !== undefined || msg.error !== undefined)) return reply(202);   // a response to us: nothing to do
      return reply(400, { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "invalid request" } });
    }
    const out = await rpc(msg);
    return out ? reply(200, out) : reply(202);
  }
  return { handle, tools };
}

/* Authorization: Bearer <token>, compared in constant time */
export function bearerOk(headers, token) {
  const h = headers.authorization;
  if (typeof h !== "string" || !h.startsWith("Bearer ")) return false;
  const a = createHash("sha256").update(h.slice(7).trim()).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}
