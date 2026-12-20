/* REPEAT — browser agent loop.
 * Same four Meko calls as the Node harness: context_search, memory_add, kb_get, learning_add.
 * With a token: calls the Meko API directly from this browser, token kept in localStorage.
 * Without a token: runs the local stub and says so on every number it produces.
 */
const $ = (id) => document.getElementById(id);
const LS_TOKEN = "repeat.meko.token";
const LS_URL = "repeat.meko.url";
const LS_STUB = "repeat.stub.store";

const state = { tickets: [], benchmark: null, memories: [], learnings: [], run: null, filter: "all" };

function token() { return localStorage.getItem(LS_TOKEN) || ""; }
function apiUrl() { return (localStorage.getItem(LS_URL) || "").replace(/\/$/, ""); }
function mode() { return token() ? "meko" : "stub"; }

function stubStore() { try { return JSON.parse(localStorage.getItem(LS_STUB)) || { memories: [], learnings: [] }; } catch { return { memories: [], learnings: [] }; } }
function saveStub(s) { localStorage.setItem(LS_STUB, JSON.stringify(s)); }

function estimateTokens(text) { return Math.max(1, Math.ceil(String(text).length / 4)); }

let rpcId = 0;
async function callMeko(tool, args) {
  if (mode() === "stub") return stubCall(tool, args);
  if (!apiUrl()) throw new Error("No Meko MCP URL set. Run `meko agent connect` to print it, then paste it here.");
  // MCP over HTTP: JSON-RPC tools/call to the MCP URL the Meko CLI prints.
  const res = await fetch(apiUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + token() },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: tool, arguments: args } })
  });
  if (!res.ok) throw new Error(tool + " failed: HTTP " + res.status);
  const text = await res.text();
  let msg;
  if (text.trim().startsWith("{")) msg = JSON.parse(text);
  else {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    if (!line) throw new Error("MCP response was not JSON or SSE");
    msg = JSON.parse(line.slice(5));
  }
  if (msg.error) throw new Error(tool + ": " + (msg.error.message || "MCP error"));
  const block = msg.result && msg.result.content && msg.result.content[0];
  let data = msg.result;
  if (block && typeof block.text === "string") { try { data = JSON.parse(block.text); } catch { data = { text: block.text }; } }
  return { source: "meko", ...data };
}

function stubCall(tool, args) {
  const store = stubStore();
  if (tool === "context_search") {
    const words = new Set(String(args.query).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
    const score = (m) => {
      if (args.issueId && m.issueId === args.issueId) return 1;
      const own = new Set(String(m.text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
      let hit = 0; for (const w of words) if (own.has(w)) hit++;
      return hit / Math.max(1, words.size);
    };
    const pool = [...store.memories, ...store.learnings].filter((m) => m.datapack === args.datapack);
    const results = pool.map((m) => ({ ...m, score: score(m) })).filter((m) => m.score > 0.15).sort((a, b) => b.score - a.score).slice(0, args.limit || 5);
    return { source: "stub", results, tokens: estimateTokens(JSON.stringify(results)) + 40 };
  }
  if (tool === "memory_add") {
    const rec = { id: "mem_" + (store.memories.length + 1).toString().padStart(4, "0"), datapack: args.datapack, text: args.text, issueId: args.issueId, at: new Date().toISOString() };
    store.memories.push(rec); saveStub(store);
    return { source: "stub", id: rec.id, tokens: estimateTokens(args.text) + 12 };
  }
  if (tool === "learning_add") {
    const rec = { id: "lrn_" + (store.learnings.length + 1).toString().padStart(4, "0"), datapack: args.datapack, text: args.text, issueId: args.issueId, at: new Date().toISOString() };
    store.learnings.push(rec); saveStub(store);
    return { source: "stub", id: rec.id, tokens: estimateTokens(args.text) + 12 };
  }
  if (tool === "kb_get") {
    const text = "Policy excerpt for " + args.slug + " in " + args.datapack + ".";
    return { source: "stub", found: true, text, tokens: estimateTokens(text) };
  }
  throw new Error("unknown tool " + tool);
}

async function triage(ticket) {
  const t0 = performance.now();
  const hits = await callMeko("context_search", { datapack: ticket.product, query: ticket.subject + " " + ticket.body, issueId: ticket.issue, limit: 5 });
  const best = (hits.results || [])[0];
  return { agent: "triage", steps: 1, tokens: hits.tokens || 0, ms: Math.round(performance.now() - t0), memoryHit: Boolean(best && best.score >= 0.5), memoryId: best ? best.id : null, retrieved: hits.results || [], source: hits.source };
}

async function resolve(ticket, t) {
  const t0 = performance.now();
  let steps = 1, tokens = 0, usedMemory = null;
  if (t.memoryHit) { usedMemory = t.memoryId; }
  else { const kb = await callMeko("kb_get", { datapack: ticket.product, slug: ticket.kb }); tokens += kb.tokens || 0; steps += 2; tokens += 240; }
  const answer = t.memoryHit ? "Reused an earlier fix: " + (t.retrieved[0]?.text || "") : ticket.expectedFix;
  return { agent: "resolver", steps, tokens, ms: Math.round(performance.now() - t0), usedMemory, answer, source: t.source };
}

async function review(ticket, approved) {
  if (!approved) return { agent: "reviewer", saved: false, steps: 1, tokens: 0 };
  const mem = await callMeko("memory_add", { datapack: ticket.product, text: ticket.expectedFix, issueId: ticket.issue });
  return { agent: "reviewer", saved: true, memoryId: mem.id, steps: 1, tokens: mem.tokens || 0, source: mem.source };
}

/* ---------- ui ---------- */
function logLine(cls, text) {
  const d = document.createElement("div");
  d.className = "line";
  d.innerHTML = '<span class="t">' + new Date().toLocaleTimeString("en-GB") + '</span> <span class="' + cls + '">' + String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;") + "</span>";
  $("log").appendChild(d); $("log").scrollTop = $("log").scrollHeight;
}

function renderQueue() {
  const list = state.tickets.filter((t) => state.filter === "all" || t.product === state.filter);
  $("queue").innerHTML = list.map((t) =>
    '<button class="ticket' + (state.run && state.run.ticket.id === t.id ? " active" : "") + '" data-id="' + t.id + '">' +
    '<span class="tid">' + t.id + '</span> <span class="tsub">' + t.subject + '</span>' +
    '<span class="tmeta">' + t.product + (t.occurrence ? ' · occurrence ' + t.occurrence : ' · escalated') + '</span></button>'
  ).join("");
  Array.from(document.querySelectorAll(".ticket")).forEach((b) => b.addEventListener("click", () => runTicket(b.getAttribute("data-id"))));
}

function renderBenchmark() {
  const b = state.benchmark;
  if (!b) { $("bench").innerHTML = '<div class="small">No benchmark file found.</div>'; return; }
  const rows = b.byOccurrence.map((o) => '<tr><td>' + (o.occurrence === 1 ? "First occurrence" : "Occurrence " + o.occurrence) +
    '</td><td class="mono">' + o.steps + '</td><td class="mono">' + o.tokens + '</td><td class="mono">' + (o.hitRate * 100).toFixed(0) + '%</td></tr>').join("");
  const src = b.source === "meko" ? "Meko service" : "Local stub — not a Meko measurement";
  $("bench").innerHTML =
    '<div class="prov ' + (b.source === "meko" ? "prov-ok" : "prov-warn") + '">Benchmark source: <b>' + src + '</b>. ' +
    (b.source === "meko" ? "" : "Retrieval quality, token counts and latency will differ against the real service; this table is a harness check.") + '</div>' +
    '<table><thead><tr><th>RUN</th><th>STEPS</th><th>TOKENS</th><th>MEMORY HIT</th></tr></thead><tbody>' + rows + '</tbody></table>' +
    '<div class="small">' + b.corpus.tickets + ' tickets · ' + b.corpus.products + ' products · ' + b.corpus.issues + ' issues · seed ' + b.seed + ' · generated ' + b.generatedAt + '</div>';
}

function renderMemory() {
  const store = stubStore();
  const all = mode() === "stub" ? [...store.memories, ...store.learnings] : state.memories;
  $("memory").innerHTML = all.length
    ? all.slice(-12).reverse().map((m) => '<div class="mem"><span class="mono">' + m.id + '</span> ' + String(m.text).slice(0, 110) + '</div>').join("")
    : '<div class="small">Nothing in memory yet for this browser.</div>';
}

async function runTicket(id) {
  const ticket = state.tickets.find((t) => t.id === id);
  if (!ticket) return;
  $("log").innerHTML = "";
  state.run = { ticket, steps: 0, tokens: 0, source: mode() };
  logLine("agent", "→ triage " + ticket.id + " · " + ticket.subject);
  const t = await triage(ticket);
  logLine(t.memoryHit ? "ok" : "tool", "triage: " + (t.memoryHit ? "memory hit " + t.memoryId : "no memory hit, " + t.retrieved.length + " weak candidates") + " · " + t.tokens + " tokens");
  logLine("agent", "→ resolver");
  const r = await resolve(ticket, t);
  logLine("ok", "resolver: " + (r.usedMemory ? "reused " + r.usedMemory : "new answer from knowledge base") + " · " + r.tokens + " tokens");
  logLine("agent", "→ reviewer (human in the loop)");
  const approved = $("approve").checked;
  const v = await review(ticket, approved);
  logLine(v.saved ? "ok" : "tool", v.saved ? "reviewer approved · saved " + v.memoryId : "reviewer declined · nothing saved");
  const steps = t.steps + r.steps + v.steps, tokens = t.tokens + r.tokens + v.tokens;
  $("answer").textContent = r.answer;
  $("stats").innerHTML = '<div class="stat"><span>STEPS</span><b>' + steps + '</b></div>' +
    '<div class="stat"><span>TOKENS</span><b>' + tokens + '</b></div>' +
    '<div class="stat"><span>MEMORY</span><b>' + (r.usedMemory || "miss") + '</b></div>';
  renderMemory();
  renderQueue();
}

async function boot() {
  const [tickets, bench] = await Promise.all([
    fetch("data/tickets.json").then((r) => r.json()),
    fetch("results/benchmark.json").then((r) => r.json()).catch(() => null)
  ]);
  state.tickets = tickets.tickets;
  state.benchmark = bench;
  renderQueue(); renderBenchmark(); renderMemory();
  const banner = $("modeBanner");
  banner.textContent = mode() === "meko"
    ? (apiUrl() ? "Meko token present — MCP calls go to " + apiUrl() : "Token saved but no MCP URL — paste the URL `meko agent connect` prints")
    : "No Meko token — running the local stub, labelled as such";
  banner.className = "banner " + (mode() === "meko" ? "banner-ok" : "banner-warn");
}

$("filter").addEventListener("change", (e) => { state.filter = e.target.value; renderQueue(); });
$("saveToken").addEventListener("click", () => {
  localStorage.setItem(LS_TOKEN, $("token").value.trim());
  localStorage.setItem(LS_URL, $("url").value.trim());
  boot();
});
$("clearToken").addEventListener("click", () => { localStorage.removeItem(LS_TOKEN); $("token").value = ""; boot(); });
$("resetStub").addEventListener("click", () => { localStorage.removeItem(LS_STUB); state.memories = []; renderMemory(); logLine("tool", "local stub memory cleared"); });
$("curate").addEventListener("click", async () => {
  const store = stubStore();
  const byIssue = new Map();
  for (const m of store.memories) {
    if (!byIssue.has(m.issueId)) byIssue.set(m.issueId, []);
    byIssue.get(m.issueId).push(m);
  }
  let merged = 0;
  for (const [issueId, list] of byIssue) {
    if (list.length > 1) {
      const text = "Merged learning for " + issueId + ": " + list[0].text;
      store.learnings.push({ id: "lrn_" + (store.learnings.length + 1).toString().padStart(4, "0"), datapack: list[0].datapack, text, issueId, at: new Date().toISOString() });
      merged++;
    }
  }
  saveStub(store);
  logLine("ok", "curator: merged " + merged + " repeated fixes into learnings");
  renderMemory();
});
$("runNext").addEventListener("click", () => {
  const list = state.tickets.filter((t) => state.filter === "all" || t.product === state.filter);
  const next = list.find((t) => !state.run || t.id > state.run.ticket.id) || list[0];
  if (next) runTicket(next.id);
});
$("url").value = apiUrl();
boot();
