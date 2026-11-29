import { Emulator } from './emulator.js';
import { InputHub, attachKeyboard, attachGamepads, attachTouch } from './input.js';
import { Tracker } from './tracker.js';
import { toast } from './toast.js';
import { secrets, downloadBlob, pickFile, debounce } from './storage.js';
import { pushGist, pullGist } from './gist.js';
import { parseQuickLog, describe } from './quicklog.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const app = $('#app');
const panel = $('#panel');
const screenEl = $('#emulator-screen');

// ---------- settings (non-secret, this device) ----------
const settings = Object.assign(
  { touchMode: 'auto', aiProvider: 'none', geminiModel: '', gistId: '', gistSav: false, gistAuto: false, lastRom: '' },
  JSON.parse(localStorage.getItem('settings') || '{}'),
);
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));

function applyTouchMode() {
  const coarse = matchMedia('(pointer: coarse)').matches;
  document.documentElement.dataset.touch = settings.touchMode === 'auto' ? (coarse ? 'on' : 'off') : settings.touchMode;
}
applyTouchMode();
matchMedia('(pointer: coarse)').addEventListener('change', applyTouchMode);

// ---------- emulator ----------
const emulator = new Emulator(screenEl);
const tracker = new Tracker({ emulator, root: $('#tracker') });
const coreStatus = $('[data-core-status]');

function setStatus(text) { coreStatus.textContent = text; }

async function refreshRomList() {
  const select = $('[data-rom-list]');
  const roms = emulator.ready ? emulator.listRoms() : [];
  select.innerHTML = roms.length
    ? roms.map((r) => `<option ${r === settings.lastRom ? 'selected' : ''}>${r.replace(/[<>&]/g, '')}</option>`).join('')
    : '<option value="">No cached ROMs</option>';
  $('[data-rom-delete]').disabled = !roms.length;

  $('[data-play-last]')?.remove();
  if (!emulator.running && roms.includes(settings.lastRom)) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'primary', textContent: `Play ${settings.lastRom}` });
    b.dataset.playLast = '';
    b.addEventListener('click', () => startRom(settings.lastRom));
    $('[data-load-rom]', screenEl).before(b);
    $('[data-load-rom]', screenEl).classList.remove('primary');
  }
}

async function startRom(name) {
  try {
    setStatus(`Starting ${name}…`);
    await emulator.start(name);
    settings.lastRom = name;
    saveSettings();
    await refreshRomList();
    tracker.syncPolling();
    toast(`Loaded ${name}`, { timeout: 2000 });
  } catch (err) {
    toast(err.message);
  }
}

let romBusy = false;
async function loadRomFromDevice() {
  if (romBusy) return;
  // No accept filter: Android doesn't know .gba and greys those files out.
  const file = await pickFile('');
  if (!file) return;
  romBusy = true;
  const previous = coreStatus.textContent;
  try {
    const name = await importRomFile(file);
    setStatus('Starting game…');
    await startRom(name);
  } catch (err) {
    setStatus(previous);
    toast(err.message, { timeout: 8000 });
  } finally {
    romBusy = false;
  }
}

function importRomFile(file) {
  return emulator.importRom(file, setStatus);
}

// ---------- actions shared by touch, keyboard, gamepad and panel buttons ----------
const FF_STEPS = [1, 2, 4];
let ffBeforeHold = null;

function updateFfLabels() {
  $$('[data-ff-label]').forEach((el) => { el.textContent = `${emulator.speed}×`; });
}
emulator.addEventListener('speed', updateFfLabels);

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      await screen.orientation?.lock?.('landscape').catch(() => {});
    }
  } catch (err) {
    toast('Fullscreen is not available here');
  }
}

async function runAction(name, pressed) {
  if (name === 'ff-hold') {
    if (pressed && ffBeforeHold === null) { ffBeforeHold = emulator.speed; emulator.setSpeed(4); }
    if (!pressed && ffBeforeHold !== null) { emulator.setSpeed(ffBeforeHold); ffBeforeHold = null; }
    return;
  }
  if (!pressed) return;
  switch (name) {
    case 'ff-toggle':
      emulator.setSpeed(FF_STEPS[(FF_STEPS.indexOf(emulator.speed) + 1) % FF_STEPS.length]);
      break;
    case 'save-state':
      toast((await emulator.saveState(1)) ? 'State saved' : 'Load a game first', { timeout: 1500 });
      break;
    case 'load-state':
      toast(emulator.loadState(1) ? 'State loaded' : 'No saved state', { timeout: 1500 });
      tracker.lastSnapshot = null;
      break;
    case 'fullscreen':
      toggleFullscreen();
      break;
    case 'drawer':
      app.dataset.drawer = app.dataset.drawer === 'open' ? 'closed' : 'open';
      break;
  }
}

const hub = new InputHub({
  press: (b) => emulator.press(b),
  release: (b) => emulator.release(b),
  action: runAction,
});
attachKeyboard(hub);
attachGamepads(hub, (pad, connected) => toast(`${connected ? 'Connected' : 'Disconnected'}: ${pad.id.slice(0, 40)}`, { timeout: 2000 }));
attachTouch(hub, $('#touch-controls'));

panel.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (btn) runAction(btn.dataset.action, true);
});
$('.stage').addEventListener('click', () => { if (app.dataset.drawer === 'open') app.dataset.drawer = 'closed'; });

$$('[data-load-rom]').forEach((b) => b.addEventListener('click', loadRomFromDevice));
$('[data-rom-list]').addEventListener('change', (e) => e.target.value && startRom(e.target.value));
$('[data-rom-delete]').addEventListener('click', async () => {
  const name = $('[data-rom-list]').value;
  if (!name || !confirm(`Remove ${name} from this device? Your .sav and states are kept.`)) return;
  await emulator.deleteRom(name);
  refreshRomList();
});

// ---------- .sav export / import ----------
$('[data-sav-export]').addEventListener('click', () => {
  const sav = emulator.getSave();
  if (!sav) return toast('No save data yet (load a game and save in-game first)');
  const base = (emulator.romPath?.split('/').pop() || 'game').replace(/\.[^.]+$/, '');
  downloadBlob(sav, `${base}.sav`);
});
$('[data-sav-import]').addEventListener('click', async () => {
  if (!emulator.running) return toast('Load the matching ROM first');
  const file = await pickFile(''); // Android greys out unknown types like .sav
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== 128 * 1024 && !confirm(`This .sav is ${bytes.length} bytes (FireRed uses 131072). Import anyway?`)) return;
  try {
    await emulator.importSave(bytes);
    tracker.lastSnapshot = null;
    toast('Save imported, game restarted');
  } catch (err) { toast(err.message); }
});

// ---------- Quick Log ----------
let pendingActions = null;
const qlForm = $('[data-quicklog]');
const qlPreview = $('[data-ql-preview]');

qlForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const message = qlForm.elements.message.value.trim();
  if (!message) return;
  const btn = qlForm.querySelector('button');
  btn.disabled = true;
  btn.textContent = '…';
  try {
    pendingActions = await parseQuickLog({ provider: settings.aiProvider, geminiModel: settings.geminiModel }, tracker.run, message);
    if (!pendingActions.length) throw new Error('Nothing to log');
    $('[data-ql-actions]').innerHTML = '';
    for (const a of pendingActions) $('[data-ql-actions]').append(Object.assign(document.createElement('li'), { textContent: describe(a) }));
    qlPreview.hidden = false;
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Log';
  }
});
$('[data-ql-cancel]').addEventListener('click', () => { pendingActions = null; qlPreview.hidden = true; });
$('[data-ql-confirm]').addEventListener('click', () => {
  if (!pendingActions) return;
  try {
    const results = tracker.applyAll(pendingActions);
    qlForm.reset();
    qlPreview.hidden = true;
    pendingActions = null;
    toast(results.join(' · '), { actions: [{ label: 'Undo', onClick: () => tracker.undo() }] });
  } catch (err) {
    toast(err.message);
  }
});

// ---------- Settings ----------
const bindInput = (sel, get, set, evt = 'change') => {
  const el = $(sel);
  if (el.type === 'checkbox') el.checked = get(); else el.value = get();
  el.addEventListener(evt, () => set(el.type === 'checkbox' ? el.checked : el.value.trim()));
};
bindInput('[data-ai-provider]', () => settings.aiProvider, (v) => { settings.aiProvider = v; saveSettings(); });
bindInput('[data-gemini-model]', () => settings.geminiModel, (v) => { settings.geminiModel = v; saveSettings(); });
bindInput('[data-touch-mode]', () => settings.touchMode, (v) => { settings.touchMode = v; saveSettings(); applyTouchMode(); });
bindInput('[data-key-anthropic]', () => secrets.get('anthropic'), (v) => secrets.set('anthropic', v));
bindInput('[data-key-gemini]', () => secrets.get('gemini'), (v) => secrets.set('gemini', v));
bindInput('[data-gh-token]', () => secrets.get('github'), (v) => secrets.set('github', v));
bindInput('[data-gist-id]', () => settings.gistId, (v) => { settings.gistId = v; saveSettings(); });
bindInput('[data-gist-sav]', () => settings.gistSav, (v) => { settings.gistSav = v; saveSettings(); });
bindInput('[data-gist-auto]', () => settings.gistAuto, (v) => { settings.gistAuto = v; saveSettings(); });

// ---------- Gist sync ----------
const gistStatus = $('[data-gist-status]');
async function doPush({ quiet = false } = {}) {
  try {
    const id = await pushGist({
      token: secrets.get('github'),
      gistId: settings.gistId,
      run: tracker.run,
      sav: settings.gistSav ? emulator.getSave() : null,
    });
    if (id !== settings.gistId) { settings.gistId = id; saveSettings(); $('[data-gist-id]').value = id; }
    gistStatus.textContent = `Pushed ${new Date().toLocaleTimeString()}`;
    if (!quiet) toast('Synced to Gist', { timeout: 1500 });
  } catch (err) {
    gistStatus.textContent = err.message;
    if (!quiet) toast(err.message);
  }
}
$('[data-gist-push]').addEventListener('click', () => doPush());
$('[data-gist-pull]').addEventListener('click', async () => {
  try {
    const { run, sav, updatedAt } = await pullGist({ token: secrets.get('github'), gistId: settings.gistId });
    if (!confirm(`Replace the current run with "${run.name}" from the Gist (updated ${new Date(updatedAt).toLocaleString()})? Undo can restore it.`)) return;
    tracker.replaceRun(run);
    gistStatus.textContent = `Pulled ${new Date().toLocaleTimeString()}`;
    if (sav) {
      toast('The Gist also has a .sav. Import it into the running game?', {
        actions: [{ label: 'Import .sav', primary: true, onClick: () => emulator.importSave(sav).then(() => toast('Save imported')).catch((e) => toast(e.message)) }],
      });
    }
  } catch (err) {
    gistStatus.textContent = err.message;
    toast(err.message);
  }
});
const autoPush = debounce(() => settings.gistAuto && secrets.get('github') && doPush({ quiet: true }), 120000);
tracker.addEventListener('change', autoPush);

// ---------- boot ----------
function envStatus() {
  $('[data-env-status]').textContent = [
    `Cross-origin isolated: ${window.crossOriginIsolated ? 'yes' : 'no'}`,
    `Core: ${emulator.ready ? 'loaded' : 'not loaded'}`,
    `Memory export: ${emulator.canReadMemory ? 'yes' : 'no'}`,
    `Offline worker: ${navigator.serviceWorker?.controller ? 'active' : 'not active'}`,
  ].join(' · ');
}

async function boot() {
  tracker.bindUI();
  await tracker.load();
  updateFfLabels();
  try {
    await emulator.init();
    setStatus('Load a ROM from your device to start.');
  } catch (err) {
    setStatus(err.message);
    $$('[data-load-rom]').forEach((b) => { b.disabled = true; });
  }
  await refreshRomList();
  tracker.syncPolling();
  envStatus();
  emulator.addEventListener('error', (e) => toast(e.detail));
}

// Handle for debugging from the browser console.
window.gbaDebug = { emulator, tracker, importRomFile, startRom };

boot();
