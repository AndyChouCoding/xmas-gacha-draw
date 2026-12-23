// End-to-end run in headless Chrome (no dependencies; Node >= 22).
// Usage: node tests/e2e.mjs [screenshotDir]
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fileUrl = "file://" + path.join(here, "..", "index.html");
const pageUrl = fileUrl + "?speed=6";
const shots = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), "gacha-shots-"));
fs.mkdirSync(shots, { recursive: true });
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "gacha-prof-"));
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--mute-audio", "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: "ignore" });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fail = [], ok = [];
const check = (cond, msg) => { (cond ? ok : fail).push(msg); console.log((cond ? "PASS " : "FAIL ") + msg); };

let ws, seq = 0; const waiters = new Map(), events = [];
async function connect() {
  for (let i = 0; i < 50; i++) { try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); const p = l.find(t => t.type === "page"); if (p) { ws = new WebSocket(p.webSocketDebuggerUrl); break; } } catch {} await sleep(200); }
  if (ws.readyState !== 1) await new Promise(r => ws.addEventListener("open", r)); // it may already be open after the retry sleep
  ws.addEventListener("message", e => { const m = JSON.parse(e.data); if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } else events.push(m); });
}
const send = (method, params = {}) => new Promise(r => { const id = ++seq; waiters.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
async function ev(expr) { const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result.result.value; }
async function shot(name) { const r = await send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(path.join(shots, name + ".png"), Buffer.from(r.result.data, "base64")); }
const space = async () => { for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, code: "Space", key: " ", windowsVirtualKeyCode: 32 }); };
const phase = () => ev("window.__app.phase");
const keyA = async () => { for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, code: "KeyA", key: "a", windowsVirtualKeyCode: 65 }); };
async function until(fn, ms = 15000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(40); } return false; }
async function load(url = pageUrl) { await send("Page.navigate", { url }); await until(() => ev("!!window.__app").catch(() => false)); }

// real mouse click at the centre of the element; true only if the element is actually on top there
async function clickSel(sel) {
  const r = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2, top = document.elementFromPoint(x, y); return { x, y, hit: !!top && (top === e || e.contains(top)), top: top ? top.className || top.id || top.tagName : "" }; })()`);
  if (!r) return { hit: false, top: "missing" };
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: r.x, y: r.y, button: "left", clickCount: 1 });
  return r;
}

async function runAll({ tag, reloadAtDraw, mouse, expectFinale = true }) {
  const seenIntro = new Set(), seenCap = new Set(), seenRev = new Set(); let draws = 0, reloaded = false, nextOk = 0, nextBad = [], capOk = 0, capBad = [];
  // time limit, not an iteration cap: a full run takes ~2500 iterations, so a count cap can cut it short
  const deadline = Date.now() + 600000; let steps = 0, reachedFinale = false;
  while (Date.now() < deadline) {
    steps++;
    const ph = await phase();
    const st = await ev("(() => { const a = window.__app, S = a.slots(); let c = 0; while (c < S.length && a.state.results[c]) c++; const p = a.state.pending; return { cur: c, round: S[Math.min(c, S.length - 1)].round, pr: p && p.length ? S[p[0]].round : 0, n: p ? p.length : 0 }; })()");
    if (ph === "finale") { reachedFinale = true; break; }
    if (ph === "intro") { if (!seenIntro.has(st.round)) { seenIntro.add(st.round); await sleep(300); await shot(`${tag}-r${st.round}-0-intro`); } await space(); }
    else if (ph === "idle") { if (await ev("document.querySelector('#btnDraw').disabled")) break; if (draws === 0 || draws === 1) await shot(`${tag}-idle-${draws}`);
      if (mouse) await clickSel("#btnDraw"); else await space(); draws++;
      if (draws === 1) { await sleep(900 / 6 + 300); await shot(`${tag}-animating`); } }
    else if (ph === "capsule") {
      if (reloadAtDraw && draws === reloadAtDraw && !reloaded) {
        reloaded = true;
        const before = await ev("JSON.stringify(window.__app.state.pending.map(i => window.__app.state.results[i].key))");
        await load();
        await until(async () => (await phase()) === "capsule");
        const after = await ev("JSON.stringify(window.__app.state.pending.map(i => window.__app.state.results[i].key))");
        const shown = await ev("[...document.querySelectorAll('#rvRow .c-name')].map(x => x.textContent).join(',')");
        const names = await ev("window.__app.state.pending.map(i => window.__app.state.results[i].name).join(',')");
        check(before === after && shown === names, `${tag}: refresh during reveal keeps the same drawn winner (${names})`);
        continue;
      }
      if (!seenCap.has(st.pr)) check(await ev("[...document.querySelectorAll('#rvRow .bigcap')].every(c => !c.textContent.includes('?') && !c.querySelector('.q'))"), `${tag}: round ${st.pr} capsule shows no question mark`);
      if (!seenCap.has(st.pr)) { seenCap.add(st.pr); await sleep(700); await shot(`${tag}-r${st.pr}-1-capsule`); }
      if (mouse) { await sleep(700); const r = await clickSel("#rvRow .bigcap"); await sleep(80); if ((await phase()) !== "capsule") capOk++; else { capBad.push(r.top); await space(); } }
      else await space();
    }
    else if (ph === "revealed") {
      if (!seenRev.has(st.pr)) { seenRev.add(st.pr); await sleep(250); await shot(`${tag}-r${st.pr}-2-revealed`); }
      if (mouse) { const r = await clickSel("#btnNext"); await sleep(80); if ((await phase()) !== "revealed") nextOk++; else { nextBad.push(r.top); await space(); } }
      else await space();
    }
    else await sleep(40);
  }
  if (mouse) {
    check(capBad.length === 0 && capOk > 0, `${tag}: clicking the capsule opens it (${capOk} ok${capBad.length ? ", blocked by: " + [...new Set(capBad)].join("/") : ""})`);
    check(nextBad.length === 0 && nextOk > 0, `${tag}: clicking 下一顆 advances (${nextOk} ok${nextBad.length ? ", blocked by: " + [...new Set(nextBad)].join("/") : ""})`);
  }
  await sleep(1200); await shot(`${tag}-finale`);
  if (expectFinale) {
    const f = await ev(`({ ph: window.__app.phase, fin: !document.querySelector("#finale").classList.contains("hidden"), rv: !document.querySelector("#reveal").classList.contains("hidden"), pending: window.__app.state.pending })`);
    check(reachedFinale && f.ph === "finale" && f.fin && !f.rv && !f.pending, `${tag}: reaches the finale with no capsule left on screen (${steps} steps, ${JSON.stringify(f)})`);
  }
  return draws;
}

try {
  await connect();
  await send("Page.enable"); await send("Runtime.enable"); await send("Network.enable");
  // count any audio contexts the page creates (the game must be silent)
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "window.__audio = 0; for (const k of ['AudioContext', 'webkitAudioContext']) if (window[k]) { const O = window[k]; window[k] = function (...a) { window.__audio++; return new O(...a); }; }" });
  await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await load(); await ev("localStorage.clear(); true"); await load();
  const pre = await ev("document.querySelector('#peopleCount').textContent");
  check(pre.startsWith("共 30 人"), `first visit preloads 30 people (${pre})`);
  await shot("00-setup-30");
  check(await ev("document.querySelector('#sTitle').value === '2027聖誕大抽獎' && document.title === '2027聖誕大抽獎'"), "default title is 2027聖誕大抽獎");
  await ev("localStorage.setItem('gashapon-draw-v1', JSON.stringify({ v: 1, title: '2027 尾牙抽獎', peopleText: '王一' })); true"); await load();
  check(await ev("document.querySelector('#sTitle').value === '2027聖誕大抽獎'"), "old saved default title is migrated to 2027聖誕大抽獎");
  await ev("localStorage.setItem('gashapon-draw-v1', JSON.stringify({ v: 1, title: 'T', peopleText: 'E1,王一,業務', prizes3c: Array.from({ length: 10 }, (_, i) => '3C 好禮 ' + (i + 1)), started: true, introShown: 1, results: { 0: { empId: 'E1', name: '王一', round: 1, prize: '500元' } } })); true"); await load();
  const mg = await ev("(() => { const o = JSON.parse(localStorage.getItem('gashapon-draw-v1')), i = [...document.querySelectorAll('#p3cInputs input')]; return { n: Object.keys(o.results).length, ph: window.__app.phase, ppl: o.peopleText, first: i[0].value, last: i[9].value }; })()");
  check(mg.n === 0 && mg.ph === "setup" && mg.ppl === "E1,王一,業務" && mg.first === "Logitech M650" && mg.last === "Nintendo Switch 2", `old save: results cleared, people kept, new 3C defaults (${JSON.stringify(mg)})`);
  await ev("localStorage.clear(); true"); await load();

  // ---- visual pass at real speed: machine sequence ----
  await load(fileUrl);
  await ev("document.querySelector('#sStart').click(); true");
  await until(async () => (await phase()) === "intro"); await space();
  await until(async () => (await phase()) === "idle"); await sleep(1500); await shot("M-0-idle");
  const t0 = Date.now(); await space();
  for (const [ms, nm] of [[550, "M-1-coin"], [1900, "M-2-crank"], [3500, "M-3-drop"], [4600, "M-4-flap"]]) { await sleep(Math.max(0, ms - (Date.now() - t0))); await shot(nm); }
  await until(async () => (await phase()) === "capsule");
  await ev("localStorage.clear(); true"); await load();

  await ev("window.confirm = () => true; document.querySelector('#sDemo').click(); true");
  await sleep(200); await shot("00-setup");

  // ---- run 1: single mode, driven by real mouse clicks, with one refresh ----
  await ev("document.querySelector('#sStart').click(); true");
  const draws1 = await runAll({ tag: "A", reloadAtDraw: 5, mouse: true });
  const s1 = await ev(`(() => { const a = window.__app, S = a.slots(), st = a.state, rs = Object.values(st.results);
    const per = [1,2,3,4,5].map(r => rs.filter(x => x.round === r).length);
    return { n: rs.length, uniq: new Set(rs.map(r => r.key)).size, per,
      prizeOk: S.every((s, i) => st.results[i] && st.results[i].prize === s.prize), pending: st.pending, csvLines: Core.csv(st, S).split("\\r\\n").length }; })()`);
  check(draws1 === 81, `A: 81 draws in single mode (got ${draws1})`);
  check(s1.n === 81 && s1.uniq === 81, `A: 81 results, all unique people (${s1.uniq})`);
  check(JSON.stringify(s1.per) === "[40,9,19,10,3]", `A: per-round counts ${JSON.stringify(s1.per)}`);
  check(s1.prizeOk, "A: every slot's prize matches the configured order");
  check(s1.csvLines === 1 + 81, `A: CSV has header + 81 rows (${s1.csvLines} lines)`);
  check(await ev("!document.querySelector('.c-redraw') && !document.body.innerHTML.includes('補抽')"), "A: no redraw button or 補抽 text remains on the page");
  await ev("document.querySelector('#btnFinaleList').click(); true"); await sleep(300); await shot("A-results");
  const hdr = await ev("[...document.querySelectorAll('#resBody th')].map(t => t.textContent).join(',') + '|' + Core.csv(window.__app.state, window.__app.slots()).split('\\r\\n')[0]");
  check(hdr === "#,輪次,獎項,獎品,工號,姓名,單位,備註|序號,輪次,獎項,獎品,工號,姓名,單位,時間", `A: results table and CSV use 工號/姓名/單位 (${hdr})`);

  // ---- run 2: batch mode ----
  await ev("document.querySelector('#btnResClose').click(); document.querySelector('#tSetup').click(); window.confirm = () => true; document.querySelector('#sReset').click(); document.querySelector('#sBatch').checked = true; document.querySelector('#sStart').click(); true");
  const draws2 = await runAll({ tag: "B", mouse: true });
  const s2 = await ev(`(() => { const rs = Object.values(window.__app.state.results); return { n: rs.length, uniq: new Set(rs.map(r => r.key)).size }; })()`);
  check(draws2 === 8 + 9 + 4 + 10 + 3, `B: batch mode needs 34 draws (got ${draws2})`);
  check(s2.n === 81 && s2.uniq === 81, `B: 81 unique winners in batch mode`);

  // ---- run 3: 30 people, list runs out before prizes do ----
  await ev("document.querySelector('#btnResClose').click(); document.querySelector('#finale').classList.add('hidden'); true");
  await ev("document.querySelector('#tSetup').click(); window.confirm = () => true; document.querySelector('#sReset').click(); document.querySelector('#sDemo30').click(); document.querySelector('#sStart').click(); true");
  await runAll({ tag: "C", expectFinale: false });
  const s3 = await ev(`(() => { const rs = Object.values(window.__app.state.results), b = document.querySelector("#btnDraw"); return { n: rs.length, uniq: new Set(rs.map(r => r.key)).size, ph: window.__app.phase, dis: b.disabled, txt: b.textContent }; })()`);
  check(s3.n === 30 && s3.uniq === 30 && s3.ph === "idle" && s3.dis && s3.txt === "名單已抽完", `C: 30 people → 30 prizes, then draw button stops (${JSON.stringify(s3)})`);
  await shot("C-exhausted");

  // ---- another tab writes the same saved state: this tab must lock and not draw ----
  await ev("document.querySelector('#tSetup').click(); window.confirm = () => true; document.querySelector('#sReset').click(); document.querySelector('#sDemo').click(); document.querySelector('#sStart').click(); true");
  await until(async () => (await phase()) === "intro"); await space(); await until(async () => (await phase()) === "idle");
  await ev("(() => { const k = 'gashapon-draw-v1', o = JSON.parse(localStorage.getItem(k)); o.introShown = 5; localStorage.setItem(k, JSON.stringify(o)); return true; })()");
  const before = await ev("Object.keys(window.__app.state.results).length");
  await space(); await sleep(600); await keyA(); await sleep(1500);
  const lk = await ev("({ locked: window.__app.locked, shown: !document.querySelector('#locked').classList.contains('hidden'), n: Object.keys(window.__app.state.results).length, auto: window.__app.auto })");
  check(lk.locked && lk.shown && lk.n === before && !lk.auto, `second tab detected: this tab locks and draws nothing (${JSON.stringify(lk)})`);
  await shot("E-locked");
  await load();

  // ---- run 4: auto mode via the A key ----
  await ev("document.querySelector('#tSetup').click(); window.confirm = () => true; document.querySelector('#sReset').click(); document.querySelector('#sDemo').click(); document.querySelector('#sBatch').checked = true; document.querySelector('#sStart').click(); true");
  await keyA();
  check(await ev("window.__app.auto"), "D: pressing A turns auto on");
  await until(async () => (await phase()) === "animating", 20000); await shot("D-auto-running");
  await keyA();
  check(!(await ev("window.__app.auto")), "D: pressing A again turns auto off");
  await until(async () => (await phase()) === "capsule", 20000); await sleep(1500);
  check((await phase()) === "capsule", "D: with auto off the capsule waits for the host");
  await keyA();
  const tAuto = Date.now();
  const finished = await until(async () => (await phase()) === "finale", 600000) && await until(async () => !(await ev("window.__app.auto")), 2000);
  const s4 = await ev(`(() => { const rs = Object.values(window.__app.state.results); return { n: rs.length, uniq: new Set(rs.map(r => r.key)).size, auto: window.__app.auto }; })()`);
  check(finished && s4.n === 81 && s4.uniq === 81 && !s4.auto, `D: auto runs all rounds to the finale and switches itself off (${JSON.stringify(s4)}, ${Math.round((Date.now() - tAuto) / 1000)}s)`);
  await shot("D-auto-finale");

  check(await ev("window.__audio === 0 && !document.querySelector('#tSound') && !document.querySelector('#sSound')"), "no sound: no audio context created after a full auto run, no sound button/option");
  const errs = events.filter(e => e.method === "Runtime.exceptionThrown").map(e => e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text);
  check(errs.length === 0, `no JS exceptions ${errs.length ? JSON.stringify(errs) : ""}`);
  const net = events.filter(e => e.method === "Network.requestWillBeSent" && !e.params.request.url.startsWith("file:") && !e.params.request.url.startsWith("data:") && !e.params.request.url.startsWith("blob:"));
  check(net.length === 0, `no network requests (offline-safe) ${net.map(e => e.params.request.url).join(" ")}`);
} catch (e) { fail.push(String(e)); console.error(e); }
finally {
  chrome.kill();
  console.log(`\n${ok.length} passed, ${fail.length} failed. Screenshots: ${shots}`);
  process.exit(fail.length ? 1 : 0);
}
