// Gen 3 (FireRed / LeafGreen engine) party structure parsing and change detection.
// Pure functions: no DOM, no emulator, so they can be unit-tested with fake bytes.

export const PRESETS = {
  firered: {
    id: 'firered',
    label: 'FireRed (BPRE)',
    polling: true,
    partyAddr: 0x02024284, // gPlayerParty: 6 x 100-byte Pokemon structs
    saveBlock2PtrAddr: 0x0300500c, // gSaveBlock2Ptr (IWRAM)
    trainerIdOffset: 0x0a, // SaveBlock2.playerTrainerId
  },
  rocket: {
    id: 'rocket',
    label: 'FireRed: Rocket Edition',
    polling: true,
    partyAddr: 0x02024284,
    saveBlock2PtrAddr: 0x0300500c,
    trainerIdOffset: 0x0a,
  },
  cfru: {
    id: 'cfru',
    label: 'CFRU hack (Unbound etc.), manual only',
    polling: false,
  },
};

export const PARTY_SIZE = 6;
export const MON_SIZE = 100;

// Order of the four 12-byte substructures, indexed by personality % 24.
const ORDERS = [
  'GAEM', 'GAME', 'GEAM', 'GEMA', 'GMAE', 'GMEA',
  'AGEM', 'AGME', 'AEGM', 'AEMG', 'AMGE', 'AMEG',
  'EGAM', 'EGMA', 'EAGM', 'EAMG', 'EMGA', 'EMAG',
  'MGAE', 'MGEA', 'MAGE', 'MAEG', 'MEGA', 'MEAG',
];

const CHARMAP = new Map([
  [0x00, ' '], [0xab, '!'], [0xac, '?'], [0xad, '.'], [0xae, '-'],
  [0xb0, '…'], [0xb1, '“'], [0xb2, '”'], [0xb3, '‘'], [0xb4, '’'],
  [0xb5, '♂'], [0xb6, '♀'], [0xb8, ','], [0xba, '/'], [0x1b, 'é'],
]);

export function decodeText(bytes) {
  let out = '';
  for (const b of bytes) {
    if (b === 0xff) break;
    if (b >= 0xbb && b <= 0xd4) out += String.fromCharCode(65 + b - 0xbb);
    else if (b >= 0xd5 && b <= 0xee) out += String.fromCharCode(97 + b - 0xd5);
    else if (b >= 0xa1 && b <= 0xaa) out += String.fromCharCode(48 + b - 0xa1);
    else out += CHARMAP.get(b) ?? '?';
  }
  return out.trim();
}

export function encodeText(str, length) {
  const out = new Uint8Array(length).fill(0xff);
  for (let i = 0; i < Math.min(str.length, length); i++) {
    const c = str.charCodeAt(i);
    if (c >= 65 && c <= 90) out[i] = 0xbb + c - 65;
    else if (c >= 97 && c <= 122) out[i] = 0xd5 + c - 97;
    else if (c >= 48 && c <= 57) out[i] = 0xa1 + c - 48;
    else out[i] = 0x00;
  }
  return out;
}

export function monKey(personality, otId) {
  return `${(personality >>> 0).toString(16).padStart(8, '0')}-${(otId >>> 0).toString(16).padStart(8, '0')}`;
}

/** Decrypts and validates one 100-byte party struct. Returns null for empty/invalid slots. */
export function parseMon(bytes) {
  if (!bytes || bytes.length < MON_SIZE) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, MON_SIZE);
  const personality = view.getUint32(0, true);
  const otId = view.getUint32(4, true);
  if (personality === 0 && otId === 0) return null;

  const flags = bytes[19];
  const key = (personality ^ otId) >>> 0;
  const data = new Uint8Array(48);
  const dv = new DataView(data.buffer);
  for (let i = 0; i < 12; i++) {
    dv.setUint32(i * 4, (view.getUint32(32 + i * 4, true) ^ key) >>> 0, true);
  }
  let sum = 0;
  for (let i = 0; i < 24; i++) sum = (sum + dv.getUint16(i * 2, true)) & 0xffff;
  if (sum !== view.getUint16(28, true)) return null; // corrupt, mid-write, or wrong game

  const order = ORDERS[personality % 24];
  const g = order.indexOf('G') * 12;
  const m = order.indexOf('M') * 12;
  const species = dv.getUint16(g, true);
  if (species === 0) return null;
  const origins = dv.getUint16(m + 2, true);
  const ivWord = dv.getUint32(m + 4, true);

  const level = bytes[84];
  const maxHp = view.getUint16(88, true);
  if (level < 1 || level > 100 || maxHp === 0) return null;

  return {
    key: monKey(personality, otId),
    personality,
    otId,
    nickname: decodeText(bytes.subarray(8, 18)) || `#${species}`,
    species,
    heldItem: dv.getUint16(g + 2, true),
    experience: dv.getUint32(g + 4, true),
    metLocation: data[m + 1],
    metLevel: origins & 0x7f,
    ball: (origins >> 11) & 0xf,
    isEgg: Boolean(flags & 0x04) || Boolean(ivWord & 0x40000000),
    status: view.getUint32(80, true),
    level,
    hp: view.getUint16(86, true),
    maxHp,
  };
}

export function parseParty(bytes) {
  const party = [];
  for (let i = 0; i < PARTY_SIZE; i++) {
    const mon = parseMon(bytes.subarray(i * MON_SIZE, (i + 1) * MON_SIZE));
    if (mon && !mon.isEgg) party.push({ ...mon, slot: i });
  }
  return party;
}

/**
 * Compares two consecutive party snapshots and returns tracker events.
 * @param prev   previous snapshot (array) or null on the first poll of a session
 * @param next   current snapshot (array)
 * @param known  Set of mon keys already recorded in the run
 * @param trainerId player's 32-bit trainer ID (null if unknown)
 */
export function diffParty(prev, next, known, trainerId) {
  const events = [];
  const prevByKey = new Map((prev || []).map((m) => [m.key, m]));

  for (const mon of next) {
    const before = prevByKey.get(mon.key);
    if (!known.has(mon.key)) {
      let type = 'caught';
      if (!prev) type = 'registered';
      else if (trainerId != null && mon.otId !== trainerId) type = 'stolen';
      events.push({ type, mon });
      continue;
    }
    if (!before) continue; // re-entered the party (e.g. withdrawn from PC)
    if (mon.level > before.level) events.push({ type: 'levelup', mon, from: before.level });
    if (before.hp > 0 && mon.hp === 0) events.push({ type: 'fainted', mon });
    if (before.hp === 0 && mon.hp > 0) events.push({ type: 'revived', mon });
  }
  return events;
}

/** Builds a fake encrypted party struct; used by the tests. */
export function buildMon({ personality, otId, nickname = 'TEST', species = 1, level = 5, hp = 20, maxHp = 20, metLocation = 0, isEgg = false }) {
  const bytes = new Uint8Array(MON_SIZE);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, personality >>> 0, true);
  view.setUint32(4, otId >>> 0, true);
  bytes.set(encodeText(nickname, 10), 8);
  bytes[19] = 0x02 | (isEgg ? 0x04 : 0);
  const data = new Uint8Array(48);
  const dv = new DataView(data.buffer);
  const order = ORDERS[(personality >>> 0) % 24];
  const g = order.indexOf('G') * 12;
  const m = order.indexOf('M') * 12;
  dv.setUint16(g, species, true);
  data[m + 1] = metLocation;
  dv.setUint16(m + 2, level & 0x7f, true);
  let sum = 0;
  for (let i = 0; i < 24; i++) sum = (sum + dv.getUint16(i * 2, true)) & 0xffff;
  view.setUint16(28, sum, true);
  const key = (personality ^ otId) >>> 0;
  for (let i = 0; i < 12; i++) view.setUint32(32 + i * 4, (dv.getUint32(i * 4, true) ^ key) >>> 0, true);
  bytes[84] = level;
  view.setUint16(86, hp, true);
  view.setUint16(88, maxHp, true);
  return bytes;
}
