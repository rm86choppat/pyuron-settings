// Offline shell for the Pyuron settings app. Network first, cache as fallback,
// so an updated page is picked up whenever the site is reachable.
const CACHE = "pyuron-settings-v8";
const SHELL = ["settings.html", "settings-app.js", "pyuron-serial.js", "pyuron-ble.js", "pyuron-keyfile.js", "manifest.webmanifest",
  "icons/pyuron-192.png", "icons/pyuron-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(fetch(e.request).then((res) => {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy));
    return res;
  }).catch(() => caches.match(e.request)));
});
