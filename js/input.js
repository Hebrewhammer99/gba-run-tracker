// Input: virtual touch pad, keyboard and Gamepad API, merged so that a button
// stays held while any source holds it.

export const DEFAULT_KEYMAP = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  KeyX: 'a', KeyZ: 'b', KeyA: 'l', KeyS: 'r',
  Enter: 'start', Backspace: 'select', ShiftRight: 'select',
};
export const KEY_ACTIONS = {
  Space: 'ff-hold', Tab: 'ff-toggle', F2: 'save-state', F4: 'load-state',
};

// Standard gamepad mapping (https://w3c.github.io/gamepad/#remapping).
const PAD_BUTTONS = { 0: 'a', 1: 'b', 2: 'b', 3: 'a', 4: 'l', 5: 'r', 8: 'select', 9: 'start', 12: 'up', 13: 'down', 14: 'left', 15: 'right' };
const PAD_ACTIONS = { 7: 'ff-hold', 6: 'ff-hold' };

export class InputHub {
  constructor({ press, release, action }) {
    this._press = press;
    this._release = release;
    this._action = action;
    this.holders = new Map(); // button -> Set(source)
  }

  down(source, button) {
    let set = this.holders.get(button);
    if (!set) this.holders.set(button, (set = new Set()));
    if (set.has(source)) return;
    set.add(source);
    if (set.size === 1) this._press(button);
  }

  up(source, button) {
    const set = this.holders.get(button);
    if (!set || !set.delete(source)) return;
    if (set.size === 0) this._release(button);
  }

  releaseSource(prefix) {
    for (const [button, set] of this.holders) {
      for (const s of [...set]) if (s.startsWith(prefix)) this.up(s, button);
    }
  }

  action(name, pressed) { this._action(name, pressed); }
}

function isTyping(target) {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

export function attachKeyboard(hub, keymap = DEFAULT_KEYMAP) {
  window.addEventListener('keydown', (e) => {
    if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    const button = keymap[e.code];
    const action = KEY_ACTIONS[e.code];
    if (!button && !action) return;
    e.preventDefault();
    if (e.repeat) return;
    if (button) hub.down(`key:${e.code}`, button);
    if (action) hub.action(action, true);
  });
  window.addEventListener('keyup', (e) => {
    const button = keymap[e.code];
    const action = KEY_ACTIONS[e.code];
    if (button) hub.up(`key:${e.code}`, button);
    if (action) hub.action(action, false);
  });
  window.addEventListener('blur', () => hub.releaseSource('key:'));
}

export function attachGamepads(hub, onChange) {
  const prev = new Map(); // `${pad}:${id}` -> pressed
  const set = (id, pressed, apply) => {
    if (Boolean(prev.get(id)) === pressed) return;
    prev.set(id, pressed);
    apply(pressed);
  };
  function poll() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const pad of pads) {
      if (!pad || !pad.connected) continue;
      const src = `pad${pad.index}`;
      pad.buttons.forEach((b, i) => {
        const pressed = b.pressed || b.value > 0.5;
        if (PAD_BUTTONS[i]) set(`${src}:b${i}`, pressed, (p) => (p ? hub.down(`${src}:b${i}`, PAD_BUTTONS[i]) : hub.up(`${src}:b${i}`, PAD_BUTTONS[i])));
        if (PAD_ACTIONS[i]) set(`${src}:a${i}`, pressed, (p) => hub.action(PAD_ACTIONS[i], p));
      });
      const [x = 0, y = 0] = pad.axes;
      const axis = { left: x < -0.5, right: x > 0.5, up: y < -0.5, down: y > 0.5 };
      for (const [dir, pressed] of Object.entries(axis)) {
        set(`${src}:axis-${dir}`, pressed, (p) => (p ? hub.down(`${src}:axis`, dir) : hub.up(`${src}:axis`, dir)));
      }
    }
    requestAnimationFrame(poll);
  }
  window.addEventListener('gamepadconnected', (e) => onChange?.(e.gamepad, true));
  window.addEventListener('gamepaddisconnected', (e) => {
    hub.releaseSource(`pad${e.gamepad.index}`);
    onChange?.(e.gamepad, false);
  });
  requestAnimationFrame(poll);
}

/** Wires the on-screen controls (elements with data-btn / data-action and the .dpad). */
export function attachTouch(hub, root) {
  const vibrate = () => navigator.vibrate?.(8);

  root.querySelectorAll('[data-btn]').forEach((el) => {
    const button = el.dataset.btn;
    const down = (e) => {
      e.preventDefault();
      el.setPointerCapture?.(e.pointerId);
      el.classList.add('is-down');
      hub.down(`touch:${e.pointerId}:${button}`, button);
      vibrate();
    };
    const up = (e) => {
      el.classList.remove('is-down');
      hub.up(`touch:${e.pointerId}:${button}`, button);
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
  });

  root.querySelectorAll('[data-action]').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      vibrate();
      hub.action(el.dataset.action, true);
    });
    el.addEventListener('pointerup', () => hub.action(el.dataset.action, false));
    el.addEventListener('pointercancel', () => hub.action(el.dataset.action, false));
  });

  // D-pad: one element, direction from the touch position (diagonals allowed).
  root.querySelectorAll('.dpad').forEach((pad) => {
    const active = new Map(); // pointerId -> Set(dirs)
    const update = (e) => {
      const r = pad.getBoundingClientRect();
      const dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
      const dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
      const dirs = new Set();
      if (Math.hypot(dx, dy) > 0.25) {
        if (dx < -0.4) dirs.add('left');
        if (dx > 0.4) dirs.add('right');
        if (dy < -0.4) dirs.add('up');
        if (dy > 0.4) dirs.add('down');
      }
      const before = active.get(e.pointerId) || new Set();
      for (const d of before) if (!dirs.has(d)) hub.up(`touch:${e.pointerId}:dpad`, d);
      for (const d of dirs) if (!before.has(d)) hub.down(`touch:${e.pointerId}:dpad`, d);
      if (dirs.size > before.size) vibrate();
      active.set(e.pointerId, dirs);
      pad.dataset.dirs = [...new Set([...active.values()].flatMap((s) => [...s]))].join(' ');
    };
    const end = (e) => {
      for (const d of active.get(e.pointerId) || []) hub.up(`touch:${e.pointerId}:dpad`, d);
      active.delete(e.pointerId);
      pad.dataset.dirs = '';
    };
    pad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      pad.setPointerCapture?.(e.pointerId);
      update(e);
    });
    pad.addEventListener('pointermove', (e) => active.has(e.pointerId) && update(e));
    pad.addEventListener('pointerup', end);
    pad.addEventListener('pointercancel', end);
    pad.addEventListener('lostpointercapture', end);
  });

  root.addEventListener('contextmenu', (e) => e.preventDefault());
}
