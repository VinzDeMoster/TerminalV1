// Firebase Cloud Messaging background notifications with optional article image.
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js", "https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
try {
  firebase.initializeApp(JSON.parse(new URLSearchParams(self.location.search).get("c")));
  const messaging=firebase.messaging();
  messaging.onBackgroundMessage(payload=>{
    const n=payload.notification||{},d=payload.data||{};
    const options={body:n.body||d.body||"",icon:"",badge:"",data:{url:d.link||payload.fcmOptions?.link||"/"},...(n.image?{image:n.image}:{})};
    return self.registration.showNotification(n.title||"TerminalV1",options);
  });
} catch (e) {}
self.addEventListener("notificationclick",event=>{event.notification.close();const url=event.notification.data?.url||"/";event.waitUntil(clients.openWindow(url));});
