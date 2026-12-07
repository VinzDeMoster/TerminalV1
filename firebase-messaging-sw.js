// Firebase Cloud Messaging service worker.
// FCM automatically displays messages containing a notification payload in the background.
// Do not call showNotification() here, otherwise each push can appear twice.
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js", "https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");
try {
  firebase.initializeApp(JSON.parse(new URLSearchParams(self.location.search).get("c")));
  firebase.messaging();
} catch (e) {
  console.error("FCM service worker initialization failed:", e);
}
