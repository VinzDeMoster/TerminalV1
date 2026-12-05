// Service worker FCM: menerima push saat halaman ditutup. Konfigurasi dibawa lewat ?c= saat didaftarkan.
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js", "https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
try {
  firebase.initializeApp(JSON.parse(new URLSearchParams(self.location.search).get("c")));
  firebase.messaging();   // pesan berisi "notification" ditampilkan otomatis; ketukan membuka tautan beritanya
} catch (e) {}
