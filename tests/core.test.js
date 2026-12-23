// Run: node --test
// Extracts the <script id="core"> block from index.html and tests the draw logic.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
const src = html.match(/<script id="core">([\s\S]*?)<\/script>/)[1];
const sandbox = { module: {}, crypto: globalThis.crypto };
vm.runInNewContext(src, sandbox);
const Core = sandbox.module.exports;
const norm = x => JSON.parse(JSON.stringify(x));
const same = (a, b, m) => assert.deepStrictEqual(norm(a), norm(b), m);

const makePeople = n => Core.parsePeople(Array.from({ length: n }, (_, i) => `E${i},人${i},部${i % 5}`).join("\n")).people;

function runAll(st, people, onEach) {
  const slots = Core.buildSlots(st.prizes3c);
  let guard = 0;
  while (Core.cursor(st, slots) < slots.length && guard++ < 1000) {
    const picked = Core.draw(st, slots, people);
    if (!picked) break;
    if (onEach) onEach(picked, slots);
    Core.confirm(st);
  }
  return slots;
}

test("slots: 5 rounds in order with 40/9/19/10/3", () => {
  const s = Core.buildSlots(Core.DEFAULT_3C);
  const count = r => s.filter(x => x.round === r).length;
  same([1, 2, 3, 4, 5].map(count), [40, 9, 19, 10, 3]);
  assert.strictEqual(s.length, 81);
  for (let i = 1; i < s.length; i++) assert.ok(s[i].round >= s[i - 1].round, "rounds ascending");
  same(s.filter(x => x.round === 1).slice(0, 20).map(x => x.prize), Array(20).fill("500元"));
  same(s.filter(x => x.round === 1).slice(20).map(x => x.prize), Array(20).fill("1,000元"));
  same(s.filter(x => x.round === 5).map(x => x.prize), ["5,000元", "5,000元", "10,000元"]);
});

test("3C names are used in order", () => {
  const names = Array.from({ length: 10 }, (_, i) => `品項${i}`);
  same(Core.buildSlots(names).filter(x => x.round === 4).map(x => x.prize), names);
});

test("default 3C items are drawn from no. 10 to no. 01", () => {
  const items = Core.buildSlots(Core.newState().prizes3c).filter(x => x.round === 4).map(x => x.prize);
  same(items, ["Logitech M650", "breo 倍輕鬆 EM002 眼部按摩器", "Philips STH3020 手持掛燙機", "Philips NA221 4.2L", "SONY WH-ULT900N ULT WEAR",
    "Apple AirPods Pro 3", "Apple Watch SE 3 GPS", "Apple iPad A16 128GB Wi-Fi", "Dyson 戴森 HP11 Purifier Hot+Cool 三合一涼暖智能空氣清淨機（銀白色）", "Nintendo Switch 2"]);
});

test("migrate: an old save loses its results once, keeps people/title/custom 3C names, gets the new default names", () => {
  const old = { v: 1, title: "T", peopleText: "E1,王一,業務", batch: true, started: true, introShown: 3, pending: [1],
    prizes3c: Array.from({ length: 10 }, (_, i) => i === 4 ? "自訂品項" : `3C 好禮 ${i + 1}`), results: { 0: { empId: "E1" }, 1: { empId: "E2" } } };
  const st = Core.migrate(old);
  same([st.results, st.pending, st.introShown, st.started], [{}, null, 0, false]);
  same([st.title, st.peopleText, st.batch], ["T", "E1,王一,業務", true]);
  same(st.prizes3c, Core.DEFAULT_3C.map((p, i) => i === 4 ? "自訂品項" : p));
  Core.draw(st, Core.buildSlots(st.prizes3c), makePeople(5));
  same(Core.migrate(norm(st)), st, "a current save is loaded unchanged");
});

test("parsePeople: header, 1/2/3 columns, dedupe, BOM, full-width comma", () => {
  const { people, dupes } = Core.parsePeople("\uFEFF工號,姓名,單位\nA1,王一,業務\nA1,王一,業務\n陳二,財務\n林三\n張四，人資\n\n");
  assert.strictEqual(people.length, 4);
  assert.strictEqual(dupes.length, 1);
  same(people.map(p => [p.empId, p.name, p.dept]), [["A1", "王一", "業務"], ["", "陳二", "財務"], ["", "林三", ""], ["", "張四", "人資"]]);
});

test("parsePeople: 工號 姓名 單位 with tab (Excel paste) or spaces, header skipped", () => {
  const tab = Core.parsePeople("工號\t姓名\t單位\nE001\t王小明\t業務部\nE002\t陳美玲\t財務部").people;
  same(tab.map(p => [p.empId, p.name, p.dept]), [["E001", "王小明", "業務部"], ["E002", "陳美玲", "財務部"]]);
  const sp = Core.parsePeople("\n  工號 姓名 單位\nE001  王小明 業務部\nE003 林三 人資").people;
  same(sp.map(p => [p.empId, p.name, p.dept]), [["E001", "王小明", "業務部"], ["E003", "林三", "人資"]]);
});

test("full run single mode: 81 unique winners, no repeats", () => {
  const st = Core.newState(), people = makePeople(150);
  let draws = 0;
  const slots = runAll(st, people, p => { assert.strictEqual(p.length, 1); draws++; });
  assert.strictEqual(draws, 81);
  const keys = Object.values(st.results).map(r => r.key);
  assert.strictEqual(keys.length, 81);
  assert.strictEqual(new Set(keys).size, 81, "no one wins twice");
  slots.forEach((s, i) => assert.strictEqual(st.results[i].prize, s.prize));
});

test("batch mode: rounds 1 and 3 draw 5 at a time, never mixing groups", () => {
  const st = Core.newState(); st.batch = true;
  const people = makePeople(150), sizes = [];
  runAll(st, people, (p, slots) => { sizes.push([slots[p[0]].round, p.length]); assert.strictEqual(new Set(p.map(i => slots[i].group)).size, 1); });
  const r = n => sizes.filter(x => x[0] === n).map(x => x[1]);
  same(r(1), Array(8).fill(5));
  same(r(2), Array(9).fill(1));
  same(r(3), [5, 5, 5, 4]);
  same(r(4), Array(10).fill(1));
  same(r(5), Array(3).fill(1));
});

test("pending draw is fixed: drawing again before confirm returns same result", () => {
  const st = Core.newState(), people = makePeople(100), slots = Core.buildSlots(st.prizes3c);
  const a = Core.draw(st, slots, people), name = st.results[a[0]].name;
  const restored = JSON.parse(JSON.stringify(st)); // simulate refresh
  const b = Core.draw(restored, slots, people);
  same(b, a);
  assert.strictEqual(restored.results[b[0]].name, name);
});

test("pool exhaustion: draw returns null instead of repeating", () => {
  const st = Core.newState(), people = makePeople(3), slots = Core.buildSlots(st.prizes3c);
  runAll(st, people);
  assert.strictEqual(Object.keys(st.results).length, 3);
  assert.strictEqual(Core.draw(st, slots, people), null);
});

test("redraw feature is gone", () => {
  assert.strictEqual(Core.redraw, undefined);
  assert.ok(!("absent" in Core.newState()));
});

test("csv export: header, rows, escaping", () => {
  const st = Core.newState(), people = Core.parsePeople('A1,王"一,業務').people, slots = Core.buildSlots(st.prizes3c);
  Core.draw(st, slots, people); Core.confirm(st);
  const out = Core.csv(st, slots).split("\r\n");
  assert.strictEqual(out.length, 2);
  assert.strictEqual(out[0], "序號,輪次,獎項,獎品,工號,姓名,單位,時間");
  assert.match(out[1], /^1,第一輪,王品商品卡,500元,A1,"王""一",業務,\d{4}-\d\d-\d\d /);
});

test("rngInt is in range and roughly uniform", () => {
  const c = [0, 0, 0, 0, 0];
  for (let i = 0; i < 50000; i++) c[Core.rngInt(5)]++;
  c.forEach(v => assert.ok(v > 9000 && v < 11000, String(c)));
});

test("one win per person: same 工號 listed twice (typo in 姓名/單位) counts as one person", () => {
  const { people, dupes } = Core.parsePeople("E001,王小明,業務部\ne001,王小名,業務\nE002,陳美玲,財務部");
  assert.strictEqual(people.length, 2);
  assert.strictEqual(dupes.length, 1);
  const st = Core.newState(), slots = Core.buildSlots(st.prizes3c);
  runAll(st, people);
  same(Object.values(st.results).map(r => r.empId).sort(), ["E001", "E002"]);
});

test("one win per person: editing a winner's 姓名/單位 afterwards does not make them eligible again", () => {
  const st = Core.newState(), slots = Core.buildSlots(st.prizes3c);
  Core.draw(st, slots, Core.parsePeople("E001,王小明,業務部").people); Core.confirm(st);
  const edited = Core.parsePeople("E001,王曉明,業務一部\nE002,陳美玲,財務部").people;
  same(Core.pool(st, edited).map(p => p.empId), ["E002"]);
});

test("one win per person: results saved by older versions (old key format) are still matched by 工號", () => {
  const st = Core.newState();
  st.results[0] = { key: "E001|王小明|業務部", empId: "E001", name: "王小明", dept: "業務部", round: 1, prize: "500元", time: 0 };
  same(Core.pool(st, Core.parsePeople("E001,王小明,業務部\nE002,陳美玲,財務部").people).map(p => p.empId), ["E002"]);
});

test("one win per person: 3000 random full runs with refreshes and double presses never repeat a winner", () => {
  for (let r = 0; r < 3000; r++) {
    let st = Core.newState(); st.batch = r % 2 === 0;
    const people = makePeople(81 + (r % 100)), slots = Core.buildSlots(st.prizes3c);
    while (Core.cursor(st, slots) < slots.length) {
      Core.draw(st, slots, people);
      if (Math.random() < .3) st = JSON.parse(JSON.stringify(st));
      if (Math.random() < .3) Core.draw(st, slots, people);
      Core.confirm(st);
    }
    const ids = Object.values(st.results).map(Core.personId);
    assert.strictEqual(new Set(ids).size, 81, `run ${r}`);
  }
});
