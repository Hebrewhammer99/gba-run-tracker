// Wrapper around the patched mGBA WASM core (vendor/mgba, built by CI).
import { debounce } from './storage.js';

const CORE_URL = new URL('../vendor/mgba/mgba.js', import.meta.url).href;
export const BUTTONS = ['a', 'b', 'select', 'start', 'right', 'left', 'up', 'down', 'r', 'l'];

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

    const Module = await factory({ canvas });
    await Module.FSInit();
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

  async importRom(file) {
    const Module = await this.init();
    await new Promise((resolve) => Module.uploadRom(file, resolve));
    await Module.FSSync();
    return file.name;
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
