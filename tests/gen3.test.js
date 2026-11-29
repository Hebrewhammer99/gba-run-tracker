// Browser tests: open tests/index.html from a local server.
import { buildMon, parseMon, parseParty, diffParty, decodeText, MON_SIZE, PRESETS } from '../js/gen3.js';
import { Tracker } from '../js/tracker.js';
import { toBase64, fromBase64 } from '../js/gist.js';

const results = [];
const test = async (name, fn) => {
  try { await fn(); results.push([true, name]); } catch (err) { results.push([false, `${name}: ${err.message}`]); }
};
const eq = (a, b, msg = '') => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
};

function party(mons) {
  const bytes = new Uint8Array(MON_SIZE * 6);
  mons.forEach((m, i) => bytes.set(buildMon(m), i * MON_SIZE));
  return bytes;
}

const TID = 0x1234abcd;
const BULBA = { personality: 0x0badf00d, otId: TID, nickname: 'BULBASAUR', species: 1, level: 5, hp: 21, maxHp: 21 };
const BIRB = { personality: 0x13572468, otId: TID, nickname: 'Birb', species: 16, level: 3, hp: 15, maxHp: 15 };
const STOLEN = { personality: 0x7777aaaa, otId: 0x99990000, nickname: 'Ekans', species: 23, level: 8, hp: 25, maxHp: 25 };

await test('round-trips every substructure order', () => {
  for (let p = 0; p < 24; p++) {
    const mon = parseMon(buildMon({ ...BIRB, personality: 0x01000000 + p }));
    if (!mon) throw new Error(`order ${p} failed`);
    eq([mon.nickname, mon.species, mon.level, mon.hp], ['Birb', 16, 3, 15], `order ${p}`);
  }
});

await test('rejects corrupted checksum', () => {
  const bytes = buildMon(BIRB);
  bytes[40] ^= 0xff;
  eq(parseMon(bytes), null);
});

await test('empty slots and eggs are skipped', () => {
  eq(parseParty(party([BULBA, { ...BIRB, isEgg: true }])).map((m) => m.nickname), ['BULBASAUR']);
});

await test('decodes Gen 3 text', () => eq(decodeText([0xc8, 0xd9, 0xde, 0xd5, 0xab, 0xff, 0xbb]), 'Neja!'));

await test('first poll registers without catch events', () => {
  const ev = diffParty(null, parseParty(party([BULBA])), new Set(), TID);
  eq(ev.map((e) => e.type), ['registered']);
});

await test('detects catch, steal, level up, faint', () => {
  const p1 = parseParty(party([BULBA]));
  const known = new Set(p1.map((m) => m.key));
  const p2 = parseParty(party([{ ...BULBA, level: 6, hp: 0 }, BIRB, STOLEN]));
  const ev = diffParty(p1, p2, known, TID);
  eq(ev.map((e) => `${e.type}:${e.mon.nickname}`), ['levelup:BULBASAUR', 'fainted:BULBASAUR', 'caught:Birb', 'stolen:Ekans']);
});

await test('base64 round trip for 128KB sav', () => {
  const sav = new Uint8Array(131072).map((_, i) => (i * 31) & 0xff);
  eq(Array.from(fromBase64(toBase64(sav))).slice(0, 64), Array.from(sav).slice(0, 64));
  eq(fromBase64(toBase64(sav)).length, 131072);
});

// End-to-end tracker polling against a fake emulator, using the real panel markup.
const html = await (await fetch('../index.html')).text();
const doc = new DOMParser().parseFromString(html, 'text/html');
const root = document.importNode(doc.querySelector('#tracker'), true);
document.body.append(root);

let memory = party([BULBA]);
const fakeEmu = {
  running: true,
  canReadMemory: true,
  read: (addr, len) => (addr === PRESETS.firered.partyAddr ? memory.slice(0, len) : null),
  read32: (addr) => {
    if (addr === PRESETS.firered.saveBlock2PtrAddr) return 0x02024588;
    if (addr === 0x02024588 + 0x0a) return TID;
    return null;
  },
};
const tracker = new Tracker({ emulator: fakeEmu, root });
tracker.save = () => {}; // don't touch the real IndexedDB run
tracker.bindUI();
tracker.render();

await test('poll: registers party silently, then catches', () => {
  tracker.poll();
  eq(Object.values(tracker.run.mons).map((m) => [m.nickname, m.origin]), [['BULBASAUR', 'registered']]);
  memory = party([BULBA, BIRB]);
  tracker.poll();
  eq(Object.values(tracker.run.mons).map((m) => m.origin), ['registered', 'caught']);
});

await test('poll: faint raises the toast with Graveyard/Revive choices', () => {
  memory = party([{ ...BULBA, hp: 0 }, BIRB]);
  tracker.poll();
  const t = [...document.querySelectorAll('.toast p')].map((p) => p.textContent);
  if (!t.includes('BULBASAUR fainted! Move to Graveyard or use a Found Revive?')) throw new Error(`toasts: ${JSON.stringify(t)}`);
  const btn = [...document.querySelectorAll('.toast button')].find((b) => b.textContent === 'Graveyard');
  btn.click();
  eq(tracker.findMon('BULBASAUR').status, 'dead');
  eq(root.querySelector('[data-graveyard-count]').textContent, '1');
});

await test('Quick Log actions apply atomically and undo', () => {
  tracker.applyAll([{ type: 'revive_found', count: 1 }, { type: 'revive', name: 'BULBASAUR' }]);
  eq(tracker.findMon('BULBASAUR').status, 'alive');
  let threw = false;
  try { tracker.applyAll([{ type: 'note', text: 'ok' }, { type: 'faint', name: 'Nobody' }]); } catch { threw = true; }
  eq(threw, true, 'bad batch should throw');
  eq(tracker.run.events[0].text, 'Used a Found Revive on BULBASAUR', 'bad batch rolled back');
  tracker.undo();
  eq(tracker.findMon('BULBASAUR').status, 'dead');
});

await test('run JSON contains no secrets fields', () => {
  const text = JSON.stringify(tracker.run);
  if (/token|apiKey|secret/i.test(text)) throw new Error('secret-like field in run');
});

const out = document.getElementById('out');
out.innerHTML = results.map(([ok, name]) => `<span class="${ok ? 'pass' : 'fail'}">${ok ? 'PASS' : 'FAIL'} ${name}</span>`).join('\n')
  + `\n\n${results.filter((r) => r[0]).length}/${results.length} passed`;
document.title = results.every((r) => r[0]) ? 'PASS' : 'FAIL';
