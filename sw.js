// Service worker InvestMatch — réseau d'abord, cache en secours (hors ligne).
const CACHE = 'investmatch-v4';
const PRECACHE = ['/app', '/app.html', '/amounts.js', '/manifest.json', '/icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  // Seules les requêtes GET peuvent être mises en cache (avant : les POST
  // passaient aussi par cache.put, qui échouait).
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // API, Supabase et Stripe : toujours réseau, jamais de cache (données privées)
  if (url.pathname.startsWith('/api/') || url.hostname.endsWith('supabase.co') || url.hostname.endsWith('stripe.com')) {
    return;
  }

  e.respondWith(
    fetch(req)
      .then(res => {
        // On ne met en cache que les vraies réponses réussies (pas les 404/500
        // ni les réponses opaques), sinon une erreur passagère restait servie hors ligne.
        if (res.ok && (res.type === 'basic' || res.type === 'cors')) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(async () =>
        (await caches.match(req))
        || (req.mode === 'navigate' && await caches.match('/app.html'))
        || Response.error())
  );
});
