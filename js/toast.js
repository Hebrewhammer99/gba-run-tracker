// Non-intrusive stacked toasts. Toasts with actions stay until handled.
const host = document.getElementById('toasts');

export function toast(message, { actions = [], timeout = 4000 } = {}) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  const text = document.createElement('p');
  text.textContent = message;
  el.append(text);

  const close = () => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 200);
  };

  if (actions.length) {
    const row = document.createElement('div');
    row.className = 'toast__actions';
    for (const { label, onClick, primary, disabled } of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.disabled = Boolean(disabled);
      if (primary) b.className = 'primary';
      b.addEventListener('click', () => {
        onClick?.();
        close();
      });
      row.append(b);
    }
    el.append(row);
  }

  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'toast__close';
  x.setAttribute('aria-label', 'Dismiss');
  x.textContent = '×';
  x.addEventListener('click', close);
  el.append(x);

  host.append(el);
  while (host.children.length > 4) host.firstElementChild.remove();
  if (!actions.length && timeout) setTimeout(close, timeout);
  return close;
}
