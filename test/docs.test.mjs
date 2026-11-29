import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { openStore } from "../server/store.mjs";
import { startApp } from "../server/main.mjs";

const line = (order, t, src = "ja") => ({ order, pre: "", src, ver: "v" + order, at: 1, [src]: { t, ver: "v" + order } });
const until = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await new Promise(r => setTimeout(r, 10)); }
};

test("a database from before documents becomes one document with one tab", () => {
  const dir = mkdtempSync(join(tmpdir(), "lmt-mig-"));
  try {
    const db = new DatabaseSync(join(dir, "minutes.db"));
    db.exec("CREATE TABLE blocks (meeting TEXT NOT NULL, id TEXT NOT NULL, ord REAL NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (meeting, id))");
    db.prepare("INSERT INTO blocks VALUES ('main', 'old0001', 1, ?)").run(JSON.stringify(line(1, "古い行")));
    db.close();
    const s = openStore(dir);
    const docs = s.docs();
    assert.equal(docs.length, 1);
    assert.equal(docs[0].tabs.length, 1);
    assert.equal(s.tabOf("old0001"), docs[0].tabs[0].id);
    assert.equal(s.get("old0001").ja.t, "古い行");
    s.close();
    const again = openStore(dir);                       // the second open changes nothing
    assert.equal(again.docs().length, 1);
    assert.equal(again.list().length, 1);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tabs keep their own lines; context stays inside a tab", () => {
  const s = openStore(":memory:");
  const { doc, tab } = s.createDoc("会議");
  const t2 = s.createTab(doc, "二");
  s.put("aaa001", line(1, "一つ目"), tab);
  s.put("bbb001", line(1, "別タブ"), t2);
  s.put("aaa002", line(2, "二つ目"), tab);
  assert.deepEqual(s.list(tab).map(r => r.id), ["aaa001", "aaa002"]);
  assert.deepEqual(s.list(t2).map(r => r.id), ["bbb001"]);
  assert.deepEqual(s.contextBefore("aaa002", "ja"), ["一つ目"]);
  assert.deepEqual(s.contextBefore("bbb001", "ja"), []);
  assert.equal(s.deleteTab(t2).length, 1);
  assert.equal(s.get("bbb001"), undefined);
  assert.equal(s.deleteTab(tab), null, "the last tab stays");
  s.moveTab(s.createTab(doc, "x"), 0);
  assert.equal(s.tabsOf(doc)[0].title, "x");
});

test("versions: deduplicated, labelled, restored with their tabs", () => {
  const s = openStore(":memory:", { keepVersions: 3 });
  const { doc, tab } = s.createDoc("会議");
  s.put("aaa001", line(1, "最初"), tab);
  const v1 = s.saveVersion(doc);
  assert.ok(v1);
  assert.equal(s.saveVersion(doc), null, "nothing changed");
  assert.equal(s.saveVersion(doc, { label: "確定版" }), v1, "a name goes on the last version");
  const t2 = s.createTab(doc, "追加");
  s.put("bbb001", line(1, "後から"), t2);
  s.put("aaa001", line(1, "書き換え"), tab);
  s.put("aaa002", line(2, "増えた"), tab);
  for (let i = 0; i < 5; i++) { s.put("aaa003", line(3, "x" + i), tab); s.saveVersion(doc); }
  const list = s.versions(doc);
  assert.equal(list.filter(v => !v.label).length, 3, "old automatic versions are pruned");
  assert.ok(list.some(v => v.id === v1 && v.label === "確定版"), "named versions are kept");

  const r = s.restoreVersion(v1);
  assert.deepEqual(s.tabsOf(doc).map(t => t.id), [tab]);
  assert.deepEqual(s.list(tab).map(r => [r.id, r.d.ja.t]), [["aaa001", "最初"]]);
  assert.ok(r.removed.includes("bbb001") && r.removed.includes("aaa002") && !r.removed.includes("aaa001"));
  assert.ok(r.tabs.includes(t2));
  assert.equal(s.version(v1).data.tabs[0].lines[0].d.ja.t, "最初");
});

test("trash: hidden from the list, restorable, purged with its versions", () => {
  const s = openStore(":memory:");
  s.trashDoc(s.docs()[0].id);                           // the empty document a new database starts with
  s.purgeTrash(-1);
  const a = s.createDoc("A"), b = s.createDoc("B");
  s.put("aaa001", line(1, "a"), a.tab);
  s.saveVersion(a.doc);
  s.trashDoc(a.doc, Date.now() - 31 * 86_400_000);
  assert.deepEqual(s.docs().map(d => d.title), ["B"]);
  assert.deepEqual(s.docs({ trash: true }).map(d => d.title), ["A"]);
  assert.equal(s.liveTab(a.tab), false);
  assert.equal(s.defaultTab(), b.tab);
  assert.deepEqual(s.purgeTrash(30 * 86_400_000), ["aaa001"]);
  assert.equal(s.doc(a.doc), null);
  assert.deepEqual(s.versions(a.doc), []);
});

/* ---- over WebSocket ---- */
async function app() {
  const tr = { async translate({ targets, body }) { return Object.fromEntries(targets.map(t => [t, `[${t}] ${body}`])); } };
  const a = await startApp({
    root: new URL("..", import.meta.url).pathname, host: "127.0.0.1", dataDir: ":memory:",
    access: null, dev: { noAuth: true, port: 0 }, logSalt: "t",
    limits: { maxLineChars: 500, maxStoreChars: 4000, maxLines: 5000, ratePerMin: 600, maxPendingPerUser: 50, versionQuietMs: 50, versionMaxMs: 1000 },
  }, { translator: tr, quiet: true });
  const port = a.ports[0];
  const open = (tab = "") => new Promise(ok => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${tab ? "?tab=" + tab : ""}`, { headers: { origin: `http://127.0.0.1:${port}` } });
    const c = { ws, msgs: [], n: 0 };
    c.call = m => new Promise(r => {
      const rid = "r" + (++c.n);
      const h = raw => { const x = JSON.parse(raw); if (x.t === "ack" && x.rid === rid) { ws.off("message", h); r(x); } };
      ws.on("message", h);
      ws.send(JSON.stringify({ ...m, rid }));
    });
    ws.on("message", m => c.msgs.push(JSON.parse(m)));
    ws.on("open", () => ok(c));
  });
  return { a, open };
}

test("each connection sees only its own tab; documents, versions and restore", async () => {
  const { a, open } = await app();
  try {
    const x = await open();
    await until(() => x.msgs.some(m => m.t === "snapshot"));
    const first = x.msgs.find(m => m.t === "snapshot");
    const doc = first.doc, tab1 = first.tab;

    const r = await x.call({ t: "tabNew", doc, title: "二つ目" });
    assert.ok(r.ok);
    const tab2 = r.data.tab;
    const y = await open(tab2);
    await until(() => y.msgs.some(m => m.t === "snapshot" && m.tab === tab2));

    x.ws.send(JSON.stringify({ t: "commit", id: "line0001", lang: "ja", text: "## 一つ目のタブ", order: 1 }));
    y.ws.send(JSON.stringify({ t: "commit", id: "line0002", lang: "ja", text: "二つ目のタブ", order: 1 }));
    await until(() => a.store.get("line0001")?.en?.ver === a.store.get("line0001")?.ver && a.store.get("line0002")?.en);
    assert.equal(a.store.tabOf("line0001"), tab1);
    assert.equal(a.store.tabOf("line0002"), tab2);
    assert.ok(!x.msgs.some(m => m.id === "line0002"), "x is not told about the other tab");
    assert.ok(!y.msgs.some(m => m.id === "line0001"));

    // heading lookup for links, from any tab
    const hs = (await y.call({ t: "headings", doc })).data;
    assert.deepEqual(hs.map(h => [h.tab, h.id, h.t.ja]), [[tab1, "line0001", "一つ目のタブ"]]);
    assert.deepEqual((await y.call({ t: "locate", id: "line0001" })).data, { tab: tab1, doc });

    // an automatic version once editing pauses
    await until(() => a.store.versions(doc).length >= 1);
    const v = a.store.versions(doc)[0].id;
    await until(() => x.msgs.some(m => m.t === "versionsChanged" && m.doc === doc));   // everyone is told

    // delete the second tab: y is moved to the first; it is saved in a version beforehand
    assert.ok((await x.call({ t: "tabDelete", tab: tab2 })).ok);
    await until(() => y.msgs.some(m => m.t === "snapshot" && m.tab === tab1));
    assert.equal(a.store.get("line0002"), undefined);

    // restore brings the tab back
    assert.ok((await x.call({ t: "restore", id: v })).ok);
    assert.equal(a.store.tabOf("line0002"), tab2);
    const vs = (await x.call({ t: "versions", doc })).data;
    assert.ok(vs.some(v => v.reason === "restore"), "the state before the restore is kept");
    const full = (await x.call({ t: "version", id: v })).data;
    assert.equal(full.data.tabs.length, 2);

    // a named version
    const named = await x.call({ t: "versionSave", doc, label: "確定版" });
    assert.ok(named.ok && named.data.id);
    assert.ok(a.store.versions(doc).some(v => v.label === "確定版"));

    // a new document, then to the trash: whoever has it open goes back to the list
    const nd = (await x.call({ t: "docNew", title: "別の会議" })).data;
    const z = await open(nd.tab);
    await until(() => z.msgs.some(m => m.t === "snapshot" && m.tab === nd.tab));
    assert.ok((await x.call({ t: "docTrash", doc: nd.doc })).ok);
    await until(() => z.msgs.some(m => m.t === "gone"));
    const lists = (await x.call({ t: "docs" })).data;
    assert.deepEqual(lists.trash.map(d => d.id), [nd.doc]);
    z.ws.send(JSON.stringify({ t: "commit", rid: "late", id: "line0009", lang: "ja", text: "遅れて", tab: nd.tab }));
    await until(() => z.msgs.some(m => m.t === "ack" && m.rid === "late"));
    assert.equal(z.msgs.find(m => m.rid === "late").code, "gone");
    assert.ok((await x.call({ t: "docPurge", doc: nd.doc })).ok);
    assert.equal(a.store.doc(nd.doc), null);

    // the document list page: no tab, no snapshot
    const h = await open("home");
    await until(() => h.msgs.some(m => m.t === "docs"));
    await new Promise(r => setTimeout(r, 50));
    assert.ok(!h.msgs.some(m => m.t === "snapshot"));
    for (const c of [x, y, z, h]) c.ws.close();
  } finally { await a.close(); }
});

test("copy: same tabs and lines under new ids; heading links point into the copy", () => {
  const s = openStore(":memory:");
  const { doc, tab } = s.createDoc("元");
  const t2 = s.createTab(doc, "二");
  s.put("head0001", { ...line(1, "見出し"), pre: "## " }, tab);
  s.put("link0001", line(1, "[見出し](#head0001) と [外](#other00001)"), t2);
  const c = s.copyDoc(doc, "元 のコピー");
  assert.equal(s.doc(c.doc).title, "元 のコピー");
  const tabs = s.tabsOf(c.doc);
  assert.deepEqual(tabs.map(t => t.title), [s.tab(tab).title, "二"]);
  const [h] = s.list(tabs[0].id), [l] = s.list(tabs[1].id);
  assert.notEqual(h.id, "head0001");
  assert.equal(h.d.pre, "## ");
  assert.equal(l.d.ja.t, `[見出し](#${h.id}) と [外](#other00001)`);
  assert.equal(s.get("link0001").ja.t, "[見出し](#head0001) と [外](#other00001)", "the original is untouched");
  assert.equal(s.linesOf(c.doc), 2);
});
