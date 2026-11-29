// Run tracker: run state, actions with undo, live Gen 3 memory polling and the panel UI.
import { PRESETS, MON_SIZE, PARTY_SIZE, parseParty, diffParty } from './gen3.js';
import { kv, debounce } from './storage.js';
import { toast } from './toast.js';

const RUN_KEY = 'run';
const MAX_UNDO = 50;
const MAX_EVENTS = 300;

export function newRun(preset = 'firered') {
  const now = new Date().toISOString();
  return { schema: 1, name: 'My run', preset, createdAt: now, updatedAt: now, mons: {}, revives: { found: 0, used: 0 }, events: [] };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export class Tracker extends EventTarget {
  constructor({ emulator, root }) {
    super();
    this.emulator = emulator;
    this.root = root;
    this.run = newRun();
    this.undoStack = [];
    this.pollingEnabled = true;
    this.lastSnapshot = null;
    this.timer = null;
    this.save = debounce(() => kv.set(RUN_KEY, this.run), 400);
  }

  async load() {
    const stored = await kv.get(RUN_KEY);
    if (stored?.schema === 1) this.run = stored;
    this.pollingEnabled = (await kv.get('pollingEnabled')) ?? true;
    this.render();
  }

  get preset() { return PRESETS[this.run.preset] || PRESETS.firered; }

  // ---------- state changes ----------

  changed() {
    this.run.updatedAt = new Date().toISOString();
    this.save();
    this.render();
    this.dispatchEvent(new Event('change'));
  }

  checkpoint() {
    this.undoStack.push(JSON.stringify(this.run));
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
  }

  undo() {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.run = JSON.parse(prev);
    this.lastSnapshot = null; // re-baseline polling against restored state
    this.changed();
    return true;
  }

  replaceRun(run) {
    this.checkpoint();
    this.run = run;
    this.lastSnapshot = null;
    this.changed();
  }

  log(type, text) {
    this.run.events.unshift({ t: new Date().toISOString(), type, text });
    this.run.events.length = Math.min(this.run.events.length, MAX_EVENTS);
  }

  findMon(name, { alive } = {}) {
    const n = String(name || '').trim().toLowerCase();
    const mons = Object.values(this.run.mons).filter((m) => m.nickname.toLowerCase() === n);
    return mons.find((m) => (alive === undefined ? m.status === 'alive' : (m.status === 'alive') === alive)) || mons[0] || null;
  }

  /** Applies one action. Used by the UI, live polling and the Quick Log. Returns a description. */
  apply(action) {
    const run = this.run;
    switch (action.type) {
      case 'catch': {
        const key = action.key || `manual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        run.mons[key] = {
          key,
          nickname: action.name || action.species || 'Unknown',
          species: action.species || null,
          level: action.level || null,
          hp: action.hp ?? null,
          maxHp: action.maxHp ?? null,
          origin: action.origin || 'caught',
          location: action.location || null,
          status: 'alive',
          inParty: Boolean(action.inParty),
          firstSeen: new Date().toISOString(),
        };
        const verb = { caught: 'Caught', stolen: 'Stole', gift: 'Received', registered: 'Tracking' }[action.origin || 'caught'] || 'Added';
        const text = `${verb} ${run.mons[key].nickname}${action.level ? ` (Lv ${action.level})` : ''}${action.location ? ` at ${action.location}` : ''}`;
        this.log(action.origin || 'caught', text);
        return text;
      }
      case 'faint': {
        const mon = action.key ? run.mons[action.key] : this.findMon(action.name, { alive: true });
        if (!mon) throw new Error(`No living mon named "${action.name}"`);
        mon.status = 'dead';
        mon.diedAt = new Date().toISOString();
        if (action.cause) mon.cause = action.cause;
        const text = `${mon.nickname} moved to the Graveyard${action.cause ? ` (${action.cause})` : ''}`;
        this.log('graveyard', text);
        return text;
      }
      case 'revive': {
        const mon = action.key ? run.mons[action.key] : this.findMon(action.name, { alive: false }) || this.findMon(action.name);
        if (!mon) throw new Error(`No mon named "${action.name}"`);
        if (run.revives.found - run.revives.used <= 0) throw new Error('No Found Revives left');
        run.revives.used += 1;
        mon.status = 'alive';
        delete mon.diedAt;
        const text = `Used a Found Revive on ${mon.nickname}`;
        this.log('revive', text);
        return text;
      }
      case 'revive_found': {
        const n = Math.max(1, Number(action.count) || 1);
        run.revives.found += n;
        const text = `Found ${n} Revive${n > 1 ? 's' : ''}${action.location ? ` at ${action.location}` : ''}`;
        this.log('item', text);
        return text;
      }
      case 'level': {
        const mon = action.key ? run.mons[action.key] : this.findMon(action.name);
        if (!mon) throw new Error(`No mon named "${action.name}"`);
        const from = mon.level;
        mon.level = Number(action.level) || mon.level;
        const text = `${mon.nickname} grew to Lv ${mon.level}${from ? ` (from ${from})` : ''}`;
        this.log('levelup', text);
        return text;
      }
      case 'note': {
        const text = String(action.text || '').trim();
        if (!text) throw new Error('Empty note');
        this.log('note', text);
        return text;
      }
      default:
        throw new Error(`Unknown action ${action.type}`);
    }
  }

  /** Applies a batch atomically with one undo checkpoint. */
  applyAll(actions) {
    this.checkpoint();
    const snapshot = this.undoStack[this.undoStack.length - 1];
    try {
      const results = actions.map((a) => this.apply(a));
      this.changed();
      return results;
    } catch (err) {
      this.run = JSON.parse(snapshot);
      this.undoStack.pop();
      throw err;
    }
  }

  // ---------- live polling ----------

  async setPolling(enabled) {
    this.pollingEnabled = enabled;
    await kv.set('pollingEnabled', enabled);
    this.syncPolling();
  }

  setPreset(id) {
    this.run.preset = id;
    this.lastSnapshot = null;
    this.changed();
    this.syncPolling();
  }

  get pollingStatus() {
    if (!this.preset.polling) return 'Manual (preset has no memory map)';
    if (!this.pollingEnabled) return 'Paused';
    if (!this.emulator.running) return 'Waiting for game';
    if (!this.emulator.canReadMemory) return 'Unavailable (core build lacks memory export)';
    return 'Live (1/s)';
  }

  syncPolling() {
    const want = this.preset.polling && this.pollingEnabled && this.emulator.running && this.emulator.canReadMemory;
    if (want && !this.timer) {
      this.lastSnapshot = null;
      this.timer = setInterval(() => this.poll(), 1000);
    } else if (!want && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.renderStatus();
  }

  readTrainerId() {
    const p = this.preset;
    const ptr = this.emulator.read32(p.saveBlock2PtrAddr);
    if (ptr == null || ptr < 0x02000000 || ptr >= 0x02040000) return null;
    return this.emulator.read32(ptr + p.trainerIdOffset);
  }

  poll() {
    const bytes = this.emulator.read(this.preset.partyAddr, MON_SIZE * PARTY_SIZE);
    if (!bytes) return;
    const party = parseParty(bytes);
    const trainerId = this.readTrainerId();
    const known = new Set(Object.keys(this.run.mons));
    const events = diffParty(this.lastSnapshot, party, known, trainerId);
    this.lastSnapshot = party;

    let dirty = false;
    const inParty = new Set(party.map((m) => m.key));
    for (const mon of Object.values(this.run.mons)) {
      if (mon.key.startsWith('manual-')) continue;
      const live = party.find((m) => m.key === mon.key);
      if (Boolean(mon.inParty) !== inParty.has(mon.key)) { mon.inParty = inParty.has(mon.key); dirty = true; }
      if (live && (mon.hp !== live.hp || mon.maxHp !== live.maxHp || mon.level !== live.level)) {
        Object.assign(mon, { hp: live.hp, maxHp: live.maxHp, level: live.level, species: live.species });
        dirty = true;
      }
    }

    for (const ev of events) {
      const m = ev.mon;
      if (ev.type === 'registered' || ev.type === 'caught' || ev.type === 'stolen') {
        this.apply({ type: 'catch', key: m.key, name: m.nickname, species: m.species, level: m.level, hp: m.hp, maxHp: m.maxHp, origin: ev.type, inParty: true });
        if (ev.type !== 'registered') toast(ev.type === 'stolen' ? `Stole ${m.nickname}!` : `Caught ${m.nickname}!`);
        dirty = true;
      } else if (ev.type === 'levelup') {
        this.log('levelup', `${m.nickname} grew to Lv ${m.level}`);
        toast(`${m.nickname} grew to Lv ${m.level}!`, { timeout: 2500 });
        dirty = true;
      } else if (ev.type === 'fainted') {
        const rec = this.run.mons[m.key];
        if (rec && rec.status === 'alive') this.promptFaint(rec);
      }
    }
    if (dirty) this.changed();
  }

  promptFaint(mon) {
    const left = this.run.revives.found - this.run.revives.used;
    toast(`${mon.nickname} fainted! Move to Graveyard or use a Found Revive?`, {
      actions: [
        { label: 'Graveyard', primary: true, onClick: () => this.applyAll([{ type: 'faint', key: mon.key }]) },
        { label: `Use Found Revive (${left})`, disabled: left <= 0, onClick: () => {
          this.checkpoint();
          this.run.revives.used += 1;
          this.log('revive', `Used a Found Revive on ${mon.nickname}`);
          this.changed();
        } },
      ],
    });
  }

  // ---------- UI ----------

  renderStatus() {
    const el = this.root.querySelector('[data-poll-status]');
    if (el) el.textContent = this.pollingStatus;
  }

  render() {
    const r = this.root;
    const mons = Object.values(this.run.mons);
    const alive = mons.filter((m) => m.status === 'alive');
    const party = alive.filter((m) => m.inParty);
    const others = alive.filter((m) => !m.inParty);
    const dead = mons.filter((m) => m.status === 'dead');
    const left = this.run.revives.found - this.run.revives.used;

    const card = (m, actions) => {
      const pct = m.maxHp ? Math.round((100 * (m.hp ?? 0)) / m.maxHp) : null;
      return `<li class="mon" data-key="${esc(m.key)}">
        <div class="mon__head"><strong>${esc(m.nickname)}</strong><span>${m.level ? `Lv ${m.level}` : ''}</span></div>
        ${pct === null ? '' : `<div class="hp" title="${m.hp}/${m.maxHp} HP"><i style="width:${pct}%" data-low="${pct <= 20}"></i></div>`}
        <div class="mon__meta">${esc(m.origin)}${m.location ? ` · ${esc(m.location)}` : ''}${m.cause ? ` · ${esc(m.cause)}` : ''}</div>
        <div class="mon__actions">${actions}</div>
      </li>`;
    };

    r.querySelector('[data-run-name]').value = this.run.name;
    r.querySelector('[data-preset]').value = this.run.preset;
    r.querySelector('[data-polling]').checked = this.pollingEnabled;
    r.querySelector('[data-polling]').disabled = !this.preset.polling;
    r.querySelector('[data-party]').innerHTML = party.map((m) => card(m, `<button data-act="faint">Graveyard</button>`)).join('') || '<li class="empty">No party members yet</li>';
    r.querySelector('[data-others]').innerHTML = others.map((m) => card(m, `<button data-act="faint">Graveyard</button>`)).join('') || '<li class="empty">None</li>';
    r.querySelector('[data-graveyard]').innerHTML = dead.map((m) => card(m, `<button data-act="revive" ${left > 0 ? '' : 'disabled'}>Use Found Revive</button>`)).join('') || '<li class="empty">Empty, for now</li>';
    r.querySelector('[data-revives]').textContent = `${left} left (${this.run.revives.found} found, ${this.run.revives.used} used)`;
    r.querySelector('[data-graveyard-count]').textContent = dead.length;
    r.querySelector('[data-events]').innerHTML = this.run.events.slice(0, 40).map((e) =>
      `<li><time>${new Date(e.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time> ${esc(e.text)}</li>`).join('') || '<li class="empty">Nothing logged yet</li>';
    r.querySelector('[data-undo]').disabled = this.undoStack.length === 0;
    this.renderStatus();
  }

  bindUI() {
    const r = this.root;
    r.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const key = btn.closest('[data-key]')?.dataset.key;
      try {
        if (btn.dataset.act === 'faint') this.applyAll([{ type: 'faint', key }]);
        if (btn.dataset.act === 'revive') this.applyAll([{ type: 'revive', key }]);
      } catch (err) { toast(err.message); }
    });
    r.querySelector('[data-run-name]').addEventListener('change', (e) => { this.run.name = e.target.value.trim() || 'My run'; this.changed(); });
    r.querySelector('[data-preset]').addEventListener('change', (e) => this.setPreset(e.target.value));
    r.querySelector('[data-polling]').addEventListener('change', (e) => this.setPolling(e.target.checked));
    r.querySelector('[data-revive-found]').addEventListener('click', () => this.applyAll([{ type: 'revive_found', count: 1 }]));
    r.querySelector('[data-undo]').addEventListener('click', () => this.undo() || toast('Nothing to undo'));
    r.querySelector('[data-add-mon]').addEventListener('submit', (e) => {
      e.preventDefault();
      const f = e.target;
      const name = f.elements.name.value.trim();
      if (!name) return;
      this.applyAll([{ type: 'catch', name, level: Number(f.elements.level.value) || null, location: f.elements.location.value.trim() || null, origin: f.elements.origin.value, inParty: true }]);
      f.reset();
    });
    r.querySelector('[data-new-run]').addEventListener('click', () => {
      if (confirm('Start a new run? The current run stays recoverable with Undo until you reload.')) this.replaceRun(newRun(this.run.preset));
    });
  }
}
