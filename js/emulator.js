// Wrapper around the patched mGBA WASM core (vendor/mgba, built by CI).
import { debounce } from './storage.js';

const CORE_URL = new URL('../vendor/mgba/mgba.js', import.meta.url).href;
export const BUTTONS = ['a', 'b', 'select', 'start', 'right', 'left', 'up', 'down', 'r', 'l'];

/** Identifies a ROM from its contents. Returns 'gba' | 'gbc' | 'gb' | 'zip' | null. */
export function detectRomType(bytes) {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'zip';
  if (bytes.length >= 0xc0 && bytes[0xb2] === 0x96) return 'gba'; // fixed value in every GBA header
  const gbLogo = [0xce, 0xed, 0x66, 0x66];
  if (bytes.length >= 0x150 && gbLogo.every((b, i) => bytes[0x104 + i] === b)) return bytes[0x143] & 0x80 ? 'gbc' : 'gb';
  return null;
}

/** Safe file name with the right extension, e.g. "Pokemon FireRed.gba". */
export function romFileName(original, ext) {
  let base = String(original || 'rom').replace(/\.(gba|gbc|gb|zip|bin|agb)$/i, '');
  base = base.replace(/[^\w .()[\]-]+/g, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 80) || 'rom';
  return `${base}.${ext}`;
}

function withTimeout(promise, ms, message) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);
}

export class Emulator extends EventTarget {
  constructor(container) {
    super();
    this.container = container;
    this.module = null;
    this.romPath = null;
    this.speed = 1;
    this._readMem = null;
  }

  get ready() { return Boolean(this.module); }
  get running() { return Boolean(this.module && this.romPath); }
  get canReadMemory() { return Boolean(this._readMem); }

  async init() {
    if (this.module) return this.module;
    if (!window.crossOriginIsolated) {
      throw new Error('Page is not cross-origin isolated yet. Reload once the service worker has installed.');
    }
    let factory;
    try {
      factory = (await import(CORE_URL)).default;
    } catch (err) {
      throw new Error('Emulator core not found (vendor/mgba). Deploy through the GitHub Actions workflow to build it.');
    }
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    canvas.id = 'emulator-canvas';
    canvas.tabIndex = -1;
    this.canvas = canvas;

    // locateFile: the preloaded mgba.data is otherwise fetched relative to the
    // page, not vendor/mgba/, and 404s, so the core never finishes starting.
    const locateFile = (path) => new URL(path, CORE_URL).href;
    const Module = await withTimeout(factory({ canvas, locateFile }), 30000, 'The emulator core took too long to start. Try reloading.');
    await withTimeout(Module.FSInit(), 30000, 'Opening device storage timed out. Try reloading.');
    Module.toggleInput(false); // we drive input ourselves (touch, keyboard, gamepad)

    const persist = debounce(() => Module.FSSync().catch(console.error), 800);
    Module.addCoreCallbacks({
      saveDataUpdatedCallback: () => {
        persist();
        this.dispatchEvent(new Event('sram'));
      },
      coreCrashedCallback: () => this.dispatchEvent(new CustomEvent('error', { detail: 'Emulator core crashed' })),
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') Module.FSSync().catch(console.error);
    });

    if (typeof Module._readGuestMemory === 'function' && Module.HEAPU8) {
      this._readMem = Module.cwrap('readGuestMemory', 'number', ['number', 'number']);
    }
    this.module = Module;
    return Module;
  }

  /** Cached ROM file names (stored in mGBA's IndexedDB filesystem, never uploaded). */
  listRoms() {
    return this.module ? this.module.listRoms().filter((n) => n !== '.' && n !== '..') : [];
  }

  /**
   * Stores a ROM in mGBA's IndexedDB-backed filesystem and returns its stored name.
   * We write it ourselves instead of Module.uploadRom, which silently never calls
   * back when the file name lacks a known extension (common with Android pickers).
   */
  async importRom(file, onStage = () => {}) {
    const Module = await this.init();
    onStage('Reading ROM…');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ext = detectRomType(bytes);
    if (!ext) throw new Error(`${file.name || 'That file'} doesn't look like a GBA/GB ROM or .zip.`);
    const name = romFileName(file.name, ext);
    onStage('Saving ROM to this device…');
    Module.FS.writeFile(`${Module.filePaths().gamePath}/${name}`, bytes);
    await withTimeout(Module.FSSync(), 60000, 'Saving the ROM to device storage timed out');
    return name;
  }

  async deleteRom(name) {
    const Module = await this.init();
    Module.FS.unlink(`${Module.filePaths().gamePath}/${name}`);
    await Module.FSSync();
  }

  async start(name) {
    const Module = await this.init();
    const path = `${Module.filePaths().gamePath}/${name}`;
    if (this.romPath) Module.quitGame();
    if (!Module.loadGame(path)) throw new Error(`Could not load ${name}`);
    this.romPath = path;
    this.mount();
    this.setSpeed(1);
    this.dispatchEvent(new CustomEvent('started', { detail: { name, gameName: Module.gameName } }));
  }

  mount() {
    this.container.querySelectorAll('canvas').forEach((c) => c !== this.canvas && c.remove());
    if (!this.canvas.isConnected) this.container.append(this.canvas);
    this.container.dataset.state = 'running';
  }

  press(button) { this.module?.buttonPress(button); }
  release(button) { this.module?.buttonUnpress(button); }

  setSpeed(multiplier) {
    this.speed = multiplier;
    this.module?.setFastForwardMultiplier(multiplier);
    this.dispatchEvent(new CustomEvent('speed', { detail: multiplier }));
  }

  pause() { this.module?.pauseGame(); }
  resume() { this.module?.resumeGame(); }

  async saveState(slot = 1) {
    if (!this.running) return false;
    const ok = this.module.saveState(slot);
    await this.module.FSSync();
    return ok;
  }

  loadState(slot = 1) {
    return this.running ? this.module.loadState(slot) : false;
  }

  /** Current SRAM bytes (FireRed: 128 KB flash). */
  getSave() {
    return this.running ? this.module.getSave() : null;
  }

  /** Replaces SRAM and reloads the game so the new save is read. */
  async importSave(bytes) {
    if (!this.running) throw new Error('Load a ROM first');
    const Module = this.module;
    Module.FS.writeFile(Module.saveName, bytes);
    await Module.FSSync();
    const name = this.romPath.split('/').pop();
    await this.start(name);
  }

  /** Reads guest memory (EWRAM/IWRAM). Returns a copy, or null if unavailable. */
  read(address, length) {
    if (!this._readMem || !this.running) return null;
    const ptr = this._readMem(address >>> 0, length);
    if (!ptr) return null;
    return this.module.HEAPU8.slice(ptr, ptr + length);
  }

  read32(address) {
    const b = this.read(address, 4);
    return b ? new DataView(b.buffer).getUint32(0, true) : null;
  }
}
