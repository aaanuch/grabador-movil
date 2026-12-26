/* Permite abrir la app sin internet. Primero intenta la red (para recibir actualizaciones) y si no, usa la copia. */
const COPIA = 'grabador-v22';
const ARCHIVOS = ['./', 'index.html', 'estilo.css', 'config.js', 'app.js', 'md5.js', 'minuta.js', 'manifest.webmanifest', 'icono-180.png', 'icono-512.png'];

self.addEventListener('install', e => e.waitUntil(caches.open(COPIA).then(c => c.addAll(ARCHIVOS)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const copia = r.clone(); caches.open(COPIA).then(c => c.put(e.request, copia)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
