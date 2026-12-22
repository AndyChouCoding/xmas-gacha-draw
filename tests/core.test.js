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

test("slots: 5 rounds in order with 40/10/20/10/3", () => {
  const s = Core.buildSlots(Core.DEFAULT_3C);
  const count = r => s.filter(x => x.round === r).length;
  same([1, 2, 3, 4, 5].map(count), [40, 10, 20, 10, 3]);
  assert.strictEqual(s.length, 83);
  for (let i = 1; i < s.length; i++) assert.ok(s[i].round >= s[i - 1].round, "rounds ascending");
  same(s.filter(x => x.round === 1).slice(0, 20).map(x => x.prize), Array(20).fill("500元"));
  same(s.filter(x => x.round === 1).slice(20).map(x => x.prize), Array(20).fill("1,000元"));
  same(s.filter(x => x.round === 5).map(x => x.prize), ["5,000元", "5,000元", "10,000元"]);
});

test("3C names are used in order", () => {
  const names = Array.from({ length: 10 }, (_, i) => `品項${i}`);
  same(Core.buildSlots(names).filter(x => x.round === 4).map(x => x.prize), names);
});

test("parsePeople: header, 1/2/3 columns, dedupe, BOM, full-width comma", () => {
  const { people, dupes } = Core.parsePeople("\uFEFF工號,姓名,部門\nA1,王一,業務\nA1,王一,業務\n陳二,財務\n林三\n張四，人資\n\n");
  assert.strictEqual(people.length, 4);
  assert.strictEqual(dupes.length, 1);
  same(people.map(p => [p.empId, p.name, p.dept]), [["A1", "王一", "業務"], ["", "陳二", "財務"], ["", "林三", ""], ["", "張四", "人資"]]);
});

test("full run single mode: 83 unique winners, no repeats", () => {
  const st = Core.newState(), people = makePeople(150);
  let draws = 0;
  const slots = runAll(st, people, p => { assert.strictEqual(p.length, 1); draws++; });
  assert.strictEqual(draws, 83);
  const keys = Object.values(st.results).map(r => r.key);
  assert.strictEqual(keys.length, 83);
  assert.strictEqual(new Set(keys).size, 83, "no one wins twice");
  slots.forEach((s, i) => assert.strictEqual(st.results[i].prize, s.prize));
});

test("batch mode: rounds 1 and 3 draw 5 at a time, never mixing groups", () => {
  const st = Core.newState(); st.batch = true;
  const people = makePeople(150), sizes = [];
  runAll(st, people, (p, slots) => { sizes.push([slots[p[0]].round, p.length]); assert.strictEqual(new Set(p.map(i => slots[i].group)).size, 1); });
  const r = n => sizes.filter(x => x[0] === n).map(x => x[1]);
  same(r(1), Array(8).fill(5));
  same(r(2), Array(10).fill(1));
  same(r(3), Array(4).fill(5));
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

test("redraw: absent person excluded forever, replacement is new", () => {
  const st = Core.newState(), people = makePeople(100), slots = Core.buildSlots(st.prizes3c);
  const [i] = Core.draw(st, slots, people), first = st.results[i];
  const nr = Core.redraw(st, i, people);
  assert.notStrictEqual(nr.key, first.key);
  assert.ok(nr.redraw);
  assert.strictEqual(st.absent.length, 1);
  Core.confirm(st);
  runAll(st, people);
  const winners = Object.values(st.results).map(r => r.key);
  assert.ok(!winners.includes(first.key), "absent person never wins later");
  assert.strictEqual(new Set(winners).size, 83);
});

test("pool exhaustion: draw and redraw return null instead of repeating", () => {
  const st = Core.newState(), people = makePeople(3), slots = Core.buildSlots(st.prizes3c);
  runAll(st, people);
  assert.strictEqual(Object.keys(st.results).length, 3);
  assert.strictEqual(Core.draw(st, slots, people), null);
  assert.strictEqual(Core.redraw(st, 0, people), null);
  assert.strictEqual(st.absent.length, 0, "failed redraw leaves state untouched");
});

test("csv export: header, rows, absent section, escaping", () => {
  const st = Core.newState(), people = Core.parsePeople('A1,"王,一",業務\nA2,陳二,財務\nA3,林三,人資').people, slots = Core.buildSlots(st.prizes3c);
  const [i] = Core.draw(st, slots, people); Core.redraw(st, i, people); Core.confirm(st);
  const out = Core.csv(st, slots).split("\r\n");
  assert.strictEqual(out[0], "序號,輪次,獎項,獎品,姓名,部門,工號,補抽,時間");
  assert.match(out[1], /^1,第一輪,王品商品卡,500元,.+,是,/);
  assert.ok(out.includes("未到現場（已取消資格）"));
});

test("rngInt is in range and roughly uniform", () => {
  const c = [0, 0, 0, 0, 0];
  for (let i = 0; i < 50000; i++) c[Core.rngInt(5)]++;
  c.forEach(v => assert.ok(v > 9000 && v < 11000, String(c)));
});
