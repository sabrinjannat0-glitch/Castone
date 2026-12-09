// KSU Compass Service Worker — Handles FCM Web Push & Mobile Top Notification Bar Alerts
const CACHE_VERSION = "ksu-compass-v13-20261209d";
const CACHE_NAME = `ksu-compass-cache-${CACHE_VERSION}`;

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      if (typeof caches !== "undefined") {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      }
      await self.clients.claim();
    })()
  );
});

function buildNotificationPayload(rawData) {
  const defaults = {
    title: "KSU Compass Urgent Alert",
    body: "You have an urgent institutional deadline notice. Open KSU Compass to review.",
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    tag: "ksu-compass-urgent",
    url: "/",
    alertId: "",
    requireInteraction: true
  };

  if (!rawData) return defaults;

  const notif = rawData.notification && typeof rawData.notification === "object" ? rawData.notification : rawData;
  const dataField = rawData.data && typeof rawData.data === "object" ? rawData.data : {};
  const fcmLink = rawData.fcmOptions?.link || "";
  const isChatPush = String(dataField.type || rawData.type || "") === "chat";

  return {
    title: notif.title || rawData.title || defaults.title,
    body: notif.body || rawData.body || rawData.message || defaults.body,
    icon: notif.icon || rawData.icon || defaults.icon,
    badge: notif.badge || rawData.badge || defaults.badge,
    tag: notif.tag || dataField.tag || rawData.tag || dataField.alertId || rawData.alertId || defaults.tag,
    url: dataField.url || fcmLink || notif.click_action || rawData.url || defaults.url,
    alertId: dataField.alertId || rawData.alertId || "",
    requireInteraction: isChatPush ? false : notif.requireInteraction !== false
  };
}

// Background Web Push (FCM) event -> displays alert in mobile/desktop OS notification bar
self.addEventListener("push", (event) => {
  let parsed = null;
  if (event.data) {
    try {
      parsed = event.data.json();
    } catch (_) {
      try {
        parsed = { body: event.data.text() };
      } catch (__) {
        parsed = null;
      }
    }
  }

  const payload = buildNotificationPayload(parsed);
  const options = {
    body: payload.body,
    icon: payload.icon,
    badge: payload.badge,
    tag: payload.tag,
    renotify: true,
    requireInteraction: payload.requireInteraction,
    vibrate: [200, 100, 200],
    data: {
      url: payload.url,
      alertId: payload.alertId
    }
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

// Foreground bridge so open pages can dispatch system-bar notifications via Service Worker
self.addEventListener("message", (event) => {
  if (!event.data || event.data.type !== "KSU_SHOW_NOTIFICATION") return;
  const payload = buildNotificationPayload(event.data.payload);
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: payload.icon,
      badge: payload.badge,
      tag: payload.tag,
      renotify: true,
      requireInteraction: payload.requireInteraction,
      vibrate: [200, 100, 200],
      data: {
        url: payload.url,
        alertId: payload.alertId
      }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || "/";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      const resolvedUrl = new URL(targetUrl, self.location.origin).href;
      for (const client of clientList) {
        if ("focus" in client) {
          client.focus();
          if ("navigate" in client && client.url !== resolvedUrl) {
            return client.navigate(resolvedUrl).catch(() => client);
          }
          return client;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(resolvedUrl);
      }
      return undefined;
    })
  );
});
