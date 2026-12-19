// Minimal service worker: just enough for "Add to Home Screen" to register
// as an installable PWA. No offline caching yet (camera page needs live
// network anyway for nothing, but keep this simple for v1).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", () => self.clients.claim());
self.addEventListener("fetch", () => {});
