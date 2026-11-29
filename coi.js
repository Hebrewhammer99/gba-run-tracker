// Registers the service worker and, if the page isn't cross-origin isolated yet,
// reloads once after the worker takes control so its COOP/COEP headers apply.
(function () {
  if (window.crossOriginIsolated) {
    sessionStorage.removeItem('coi-reloaded');
  }
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;

  function reloadOnce() {
    if (window.crossOriginIsolated || sessionStorage.getItem('coi-reloaded')) return;
    sessionStorage.setItem('coi-reloaded', '1');
    location.reload();
  }

  navigator.serviceWorker.register('./sw.js').then(function () {
    if (window.crossOriginIsolated) return;
    if (navigator.serviceWorker.controller) {
      reloadOnce();
    } else {
      navigator.serviceWorker.addEventListener('controllerchange', reloadOnce);
    }
  }).catch(function (err) {
    console.warn('Service worker registration failed', err);
  });
})();
