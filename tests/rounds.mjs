// Round-by-round and full-run stress test in headless Chrome (muted).
//   node tests/rounds.mjs [repeat=1] [seed]
// 1. Each round 1–5 on its own (earlier rounds seeded), in every play style
//    (mouse / keys / mixed / rapid presses / auto), single and batch mode.
// 2. Full runs 1→5 with disruptions mixed in at random: refresh at any phase, results list
//    open/close, setup in/out, auto on/off, rapid presses.
// Every step checks the stage invariants: exactly the right overlay is shown for the phase,
// buttons match, a drawn winner never changes, no person wins twice, prizes follow the order.
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPEAT = Math.max(1, +(process.argv[2] || 1));
let seed = +(process.argv[3] || Date.now() % 1e9);
const SPEED = 8, URL0 = pathToFileURL(path.join(ROOT, "index.html")).href + "?speed=" + SPEED;
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9400 + Math.floor(Math.random() * 400), prof = fs.mkdtempSync(path.join(os.tmpdir(), "gacha-prof-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${prof}`, "--no-first-run", "--mute-audio", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; // reproducible choices
const pick = a => a[Math.floor(rnd() * a.length)];
const startSeed = seed;

let ws, seq = 0; const waiters = new Map(), exceptions = [];
for (let i = 0; i < 50 && !ws; i++) { try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); const p = l.find(t => t.type === "page"); if (p) ws = new WebSocket(p.webSocketDebuggerUrl); } catch {} await sleep(200); }
if (ws.readyState !== 1) await new Promise(r => ws.addEventListener("open", r));
ws.addEventListener("message", e => { const m = JSON.parse(e.data); if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } else if (m.method === "Runtime.exceptionThrown") exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); });
const send = (method, params = {}) => new Promise(r => { const id = ++seq; waiters.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
async function ev(x) { const r = await send("Runtime.evaluate", { expression: x, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(x.slice(0, 80) + " → " + JSON.stringify(r.result.exceptionDetails.exception?.description)); return r.result.result.value; }
const key = async (code, k, vk) => { for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, code, key: k, windowsVirtualKeyCode: vk }); };
const space = () => key("Space", " ", 32), keyA = () => key("KeyA", "a", 65);
async function until(fn, ms = 20000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(30); } return false; }
async function load() { await send("Page.navigate", { url: URL0 }); await until(() => ev("!!window.__app").catch(() => false)); }
const phase = () => ev("window.__app.phase");
async function click(sel) { // real mouse click; reports whether the element was really on top
  const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2, t = document.elementFromPoint(x, y); return { x, y, hit: !!t && (t === e || e.contains(t)), top: t ? (t.id || t.className || t.tagName) : "" }; })()`);
  if (!r) return { hit: false, top: "missing" };
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
  return r;
}

// ---- state snapshot + stage invariants ----
const SNAP = `(() => { const a = window.__app, S = a.slots(), st = a.state, vis = s => !document.querySelector(s).classList.contains("hidden");
  const rs = Object.entries(st.results), pend = st.pending || [];
  const next = document.querySelector("#btnNext"), nb = next.getBoundingClientRect();
  return { ph: a.phase, cur: Core.cursor(st, S), n: rs.length, pend, auto: a.auto, batch: st.batch,
    vis: { reveal: vis("#reveal"), intro: vis("#intro"), finale: vis("#finale"), results: vis("#results"), setup: vis("#setup"), locked: vis("#locked") },
    caps: document.querySelectorAll("#rvRow .item").length, capIdx: [...document.querySelectorAll("#rvRow .item")].map(x => +x.dataset.idx),
    cardNames: [...document.querySelectorAll("#rvRow .c-name")].map(x => x.textContent), pendNames: pend.map(i => st.results[i] && st.results[i].name),
    nextShown: !next.classList.contains("hidden") && nb.width > 0,
    shells: [...document.querySelectorAll("#rvRow .bigcap")].map(x => x.style.getPropertyValue("--shell")), capCols: pend.map(i => st.results[i] && st.results[i].capColor),
    tray: document.querySelector("#outCap").style.getPropertyValue("--c"), palette: pend.length ? (() => { const c = window.__app.capColors(S[pend[0]].round); return c; })() : [],
    keys: rs.map(([i, r]) => [+i, Core.personId(r)]), prizeOk: rs.every(([i, r]) => S[i] && r.prize === S[i].prize && r.round === S[i].round),
    // how many a draw at this point should contain: recompute from the results without the pending ones
    expectN: (() => { const r = Object.assign({}, st.results); pend.forEach(i => delete r[i]); return Core.nextCount(Object.assign({}, st, { results: r, pending: null }), S); })() }; })()`;

let violations = [];
function checkSnap(s, ctx, mem) {
  const v = m => violations.push(`[${ctx}] ${m} :: ${JSON.stringify({ ph: s.ph, cur: s.cur, n: s.n, pend: s.pend, vis: s.vis, caps: s.caps, next: s.nextShown })}`);
  const o = s.vis;
  if (s.ph === "setup" && !o.setup) v("setup phase without the setup screen");
  if (s.ph !== "setup" && o.setup) v("setup screen shown outside setup phase");
  if (o.locked) v("tab locked unexpectedly");
  const shown = ["reveal", "intro", "finale"].filter(k => o[k]);
  const want = { intro: ["intro"], idle: [], animating: [], capsule: ["reveal"], opening: ["reveal"], revealed: ["reveal"], finale: ["finale"], setup: shown }[s.ph];
  if (!want) v("unknown phase " + s.ph);
  else if (want.join() !== shown.join()) v(`overlay mismatch: phase ${s.ph} shows [${shown}]`);
  if (["animating", "capsule", "opening", "revealed"].includes(s.ph) && !s.pend.length) v("phase needs a pending draw but none");
  if (["idle", "intro", "finale"].includes(s.ph) && s.pend.length) v("pending draw left over in " + s.ph);
  if (["capsule", "opening", "revealed"].includes(s.ph)) {
    if (s.caps !== s.pend.length || s.capIdx.join() !== s.pend.join()) v("capsules on screen do not match the pending draw");
    if (s.cardNames.join() !== s.pendNames.join()) v("cards do not show the drawn winners");
    if (s.capCols.some(c => !c) || s.shells.join() !== s.capCols.join()) v(`capsule shells ${JSON.stringify(s.shells)} do not match the saved capsule colors ${JSON.stringify(s.capCols)}`);
    if (s.capCols.some(c => !s.palette.includes(c))) v(`capsule color not from this round's palette ${JSON.stringify(s.capCols)}`);
    if (s.tray && s.tray !== s.capCols[0]) // after a refresh the tray is empty, so this only checks machine drops v(`capsule in the tray (${s.tray}) is not the one opened (${s.capCols[0]})`);
    s.pend.forEach((i, k) => { const key = "c" + i; if (mem.has(key) && mem.get(key) !== s.capCols[k]) v(`slot ${i} capsule color changed`); mem.set(key, s.capCols[k]); });
  }
  if (s.ph === "revealed" && !s.nextShown) v("revealed but no next button");
  if ((s.ph === "capsule" || s.ph === "opening") && s.nextShown) v("next button shown before the capsule opened");
  if (!s.prizeOk) v("a result's prize does not match its slot");
  const ids = s.keys.map(k => k[1]); if (new Set(ids).size !== ids.length) v("same person won twice");
  for (const [i, id] of s.keys) { if (mem.has(i) && mem.get(i) !== id) v(`slot ${i} winner changed (re-draw)`); mem.set(i, id); }
  for (const i of mem.keys()) if (typeof i === "number" && !s.keys.some(k => k[0] === i)) v(`slot ${i} result disappeared`);
  if (s.pend.length && mem.pend && mem.pend.join() !== s.pend.join() && mem.pend.some(i => s.pend.includes(i))) v("pending draw changed without confirming");
  if (s.pend.length && (!mem.pend || mem.pend.join() !== s.pend.join())) { // a new draw appeared
    if (s.pend.length !== s.expectN) v(`draw size ${s.pend.length}, expected ${s.expectN}`);
    mem.draws = (mem.draws || 0) + 1;
  }
  mem.pend = s.pend.length ? s.pend : null;
}
const snap = () => ev(SNAP);

// ---- seeding: earlier rounds already drawn, start right at round r ----
const ROUND_START = { 1: 0, 2: 40, 3: 50, 4: 70, 5: 80 }, ROUND_END = { 1: 40, 2: 50, 3: 70, 4: 80, 5: 83 };
async function seedAt(r, batch) {
  await load();
  await ev(`(() => { localStorage.clear(); const st = Core.newState(); st.peopleText = window.__app.demoNames(100); st.started = true; st.introShown = ${r - 1}; st.batch = ${batch};
    const people = Core.parsePeople(st.peopleText).people, S = Core.buildSlots(st.prizes3c);
    while (Core.cursor(st, S) < ${ROUND_START[r]}) { Core.draw(st, S, people); Core.confirm(st); }
    localStorage.setItem("gashapon-draw-v1", JSON.stringify(st)); return true; })()`);
  await load();
}

// ---- one action in the given style ----
async function act(s, style, mem, ctx) {
  const viaMouse = style === "mouse" || (style !== "keys" && rnd() < .5);
  const need = async (r, what) => { if (!r.hit) violations.push(`[${ctx}] ${what} not clickable (covered by ${r.top})`); };
  if (s.ph === "intro") { if (viaMouse) await click("#intro"); else await space(); }
  else if (s.ph === "idle") { if (viaMouse) await need(await click("#btnDraw"), "draw button"); else await space(); }
  else if (s.ph === "capsule") { // the hidden card sits over the capsule; any click on the reveal opens it, so check the effect
    await sleep(1100 / SPEED + rnd() * 120); // let the capsules finish flying in before aiming at one
    if (viaMouse) await click("#rvRow .bigcap"); else await space();
    await sleep(40); if ((await phase()) === "capsule") violations.push(`[${ctx}] ${viaMouse ? "click" : "space"} did not open the capsule`);
  }
  else if (s.ph === "revealed") {
    if (viaMouse) await need(await click("#btnNext"), "next button"); else await space();
    // one press must advance exactly one step: never straight into a new draw
    await sleep(60); const p = await phase();
    if (p === "animating" || p === "capsule") violations.push(`[${ctx}] one ${viaMouse ? "click" : "space"} on 下一顆 also started a new draw`);
  }
  if (style === "rapid" && ["animating", "opening", "capsule"].includes(s.ph)) { // mash during the animation
    for (let k = 0; k < 3; k++) { await space(); await click(pick(["#btnDraw", "#reveal", "#machine", "#rvRow .bigcap"])); }
  }
}

async function play({ ctx, style, stop, disrupt = false, mem, timeout = 600000 }) {
  const t0 = Date.now(); let steps = 0;
  if (style === "auto") await keyA();
  while (Date.now() - t0 < timeout) {
    steps++;
    const s = await snap(); checkSnap(s, ctx, mem);
    if (await stop(s)) return { ok: true, steps, s };
    if (s.vis.results && style !== "auto") { violations.push(`[${ctx}] results list opened on its own during ${s.ph}`); await click("#btnResClose"); continue; }
    if (disrupt && rnd() < .06) { await disruption(s, ctx, mem); continue; }
    if (style === "auto") { if (!s.auto && !["setup"].includes(s.ph)) { if (s.vis.results) await click("#btnResClose"); await keyA(); } await sleep(40); continue; }
    if (["animating", "opening"].includes(s.ph) && style !== "rapid") { await sleep(30); continue; }
    await act(s, style, mem, ctx);
  }
  violations.push(`[${ctx}] did not finish in time`);
  return { ok: false, steps };
}

// random disruptions during a full run
async function disruption(s, ctx, mem) {
  const d = pick(["reload", "list", "setup", "auto", "mash"]);
  mem.log.push(`${d}@${s.ph}`);
  if (d === "reload") {
    const before = JSON.stringify(s.pend);
    await load(); await sleep(50);
    const a = await snap();
    if (JSON.stringify(a.pend) !== before) violations.push(`[${ctx}] refresh changed the pending draw ${before} → ${JSON.stringify(a.pend)}`);
    if (s.pend.length && a.ph !== "capsule") violations.push(`[${ctx}] refresh during a draw did not bring the capsule back (${a.ph})`);
  } else if (d === "list") { // the top bar is only reachable when no overlay covers it
    if (!["idle", "animating"].includes(s.ph)) return;
    const n0 = s.n; await click("#tList"); await sleep(50);
    if (!(await ev("!document.querySelector('#results').classList.contains('hidden')"))) violations.push(`[${ctx}] results list did not open`);
    await space(); await space(); await sleep(80); // must do nothing while the list is open
    const a = await snap(); if (a.n !== n0 || a.ph !== s.ph && !["animating", "opening"].includes(s.ph)) violations.push(`[${ctx}] keys acted while the results list was open (${s.ph}→${a.ph}, ${n0}→${a.n})`);
    await click("#btnResClose");
  } else if (d === "setup") {
    if (s.ph !== "idle") return;
    const n0 = s.n; await click("#tSetup"); await sleep(50);
    if ((await phase()) !== "setup") violations.push(`[${ctx}] setup did not open from ${s.ph}`);
    await click("#sStart"); await sleep(50);
    const a = await snap(); if (a.n !== n0 || !["idle", "intro"].includes(a.ph)) violations.push(`[${ctx}] setup round-trip changed the draw (${a.ph}, ${n0}→${a.n})`);
  } else if (d === "auto") {
    await keyA(); await sleep(200 + rnd() * 1500); if (await ev("window.__app.auto")) await keyA();
    await until(async () => !(await ev("window.__app.auto")), 2000);
  } else {
    for (let k = 0; k < 4; k++) { await space(); await click(pick(["#btnDraw", "#reveal", "#rvRow .bigcap", "#btnNext"])); }
  }
}

// ---- run ----
const results = [];
const want = ctx => !process.env.ONLY || ctx.includes(process.env.ONLY); // ONLY="round 5" runs matching scenarios only
function record(name, extra = "") {
  const bad = violations.concat(exceptions.map(e => "JS exception: " + e));
  results.push({ name, ok: !bad.length }); console.log(`${bad.length ? "FAIL" : "PASS"} ${name}${extra ? " " + extra : ""}`);
  bad.slice(0, 8).forEach(b => console.log("     " + b)); violations = []; exceptions.length = 0;
}
try {
  await send("Runtime.enable"); await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  console.log(`seed ${startSeed}, repeat ${REPEAT}, speed ${SPEED}`);
  for (let rep = 1; rep <= REPEAT; rep++) {
    // 1. each round on its own
    for (const r of [1, 2, 3, 4, 5]) for (const batch of [false, true]) for (const style of ["mouse", "keys", "mixed", "rapid", "auto"]) {
      const ctx = `#${rep} round ${r} ${batch ? "batch" : "single"} ${style}`;
      if (!want(ctx)) continue;
      await seedAt(r, batch);
      const mem = new Map(); mem.log = [];
      const stop = async s => s.cur >= ROUND_END[r] && !s.pend.length && (r === 5 ? s.ph === "finale" : s.ph === "intro" || s.ph === "idle");
      const out = await play({ ctx, style, stop, mem });
      if (style === "auto" && (await ev("window.__app.auto"))) await keyA();
      if (out.ok) {
        const s = out.s, inRound = s.keys.filter(([i]) => i >= ROUND_START[r] && i < ROUND_END[r]).length;
        if (inRound !== ROUND_END[r] - ROUND_START[r]) violations.push(`[${ctx}] round has ${inRound} winners`);
        if (r < 5 && !["auto", "rapid"].includes(style) && s.ph !== "intro") // mashing may legitimately close the next intro violations.push(`[${ctx}] next round intro not shown (${s.ph})`);
        if (r === 5) { const c = await ev("Core.csv(window.__app.state, window.__app.slots()).split('\\r\\n').length"); if (c !== 84) violations.push(`[${ctx}] CSV has ${c} lines`); }
      }
      record(ctx, `(${mem.draws || 0} draws, ${out.steps} steps)`);
    }
    // 2. the last (grand) prize must not be revealed before its capsule opens
    if (want(`#${rep} last draw cannot be spoiled`)) {
      const ctx = `#${rep} last draw cannot be spoiled`;
      await seedAt(5, false);
      await until(async () => (await phase()) === "intro"); await space();
      for (let k = 0; k < 2; k++) { await until(async () => (await phase()) === "idle"); await space(); await until(async () => (await phase()) === "capsule"); await space(); await until(async () => (await phase()) === "revealed"); await space(); }
      await until(async () => (await phase()) === "idle"); await click("#btnDraw"); await sleep(30);
      const mid = await ev(`({ ph: window.__app.phase, dis: document.querySelector("#btnDraw").disabled, sub: document.querySelector("#pSub").textContent })`);
      if (mid.ph !== "animating" || !mid.dis || mid.sub.includes("全部獎項已抽完")) violations.push(`[${ctx}] during the last animation the panel/button already say done ${JSON.stringify(mid)}`);
      await click("#btnDraw"); await click("#btnDraw"); await sleep(30); // a double-click on 抽獎
      if (await ev("!document.querySelector('#results').classList.contains('hidden')")) { violations.push(`[${ctx}] a second click on 抽獎 opened the winners list mid-draw`); await click("#btnResClose"); }
      await click("#tList"); await sleep(30); // opening the list on purpose must not show the winner yet
      const row = await ev(`(() => { const w = window.__app.state.results[82]; const tr = [...document.querySelectorAll("#resBody tbody tr")].find(t => t.firstChild.textContent === "83"); return { leak: !!tr && (tr.textContent.includes(w.name) || tr.textContent.includes(w.empId)), shown: !!tr }; })()`);
      if (!row.shown || row.leak) violations.push(`[${ctx}] winners list mid-draw ${JSON.stringify(row)}`);
      await click("#btnResClose");
      await until(async () => (await phase()) === "capsule"); await space(); await until(async () => (await phase()) === "revealed"); await space();
      await sleep(100); const f = await snap();
      if (f.ph !== "finale" || f.vis.reveal || f.n !== 83) violations.push(`[${ctx}] did not end at the finale (${f.ph})`);
      record(ctx);
    }
    // 3. full runs 1→5 with disruptions
    for (const batch of [false, true]) for (const style of ["mixed", "rapid"]) {
      const ctx = `#${rep} full run ${batch ? "batch" : "single"} ${style} + disruptions`;
      if (!want(ctx)) continue;
      await load(); await ev(`localStorage.clear(); true`); await load();
      await ev(`window.confirm = () => true; document.querySelector('#sDemo').click(); document.querySelector('#sBatch').checked = ${batch}; true`);
      await click("#sStart");
      const mem = new Map(); mem.log = [];
      const out = await play({ ctx, style, disrupt: true, mem, stop: async s => s.ph === "finale" });
      if (out.ok) {
        const s = await snap();
        if (s.n !== 83 || new Set(s.keys.map(k => k[1])).size !== 83) violations.push(`[${ctx}] finale with ${s.n} results`);
        await click("#btnFinaleList"); await sleep(100);
        const rows = await ev("document.querySelectorAll('#resBody tbody tr').length");
        if (rows !== 83) violations.push(`[${ctx}] results table has ${rows} rows`);
        await click("#btnResClose");
        await sleep(300); const after = await snap();
        if (after.vis.reveal || after.vis.intro) violations.push(`[${ctx}] an overlay came back after the finale`);
      }
      record(ctx, `(${mem.draws || 0} draws; disruptions: ${mem.log.join(" ")})`);
    }
  }
} catch (e) { console.log("ERROR " + e.stack); results.push({ name: "harness", ok: false }); }
const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed (seed ${startSeed})`);
chrome.kill(); await new Promise(r => { chrome.once("exit", r); setTimeout(r, 3000); });
try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
process.exit(failed ? 1 : 0);
