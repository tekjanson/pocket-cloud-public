"use strict";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        payload = { body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }
  const title = String(payload.title || "Pocket Cloud");
  const body = String(payload.body || "Notification ready.");
  const tag = String(payload.tag || "pocket-cloud");
  const app = String(payload.app || (payload.data && payload.data.app) || "agy");
  const url = String(payload.url || (payload.data && payload.data.url) || "/#agy");
  const data = {
    ...(payload.data && typeof payload.data === "object" ? payload.data : {}),
    app,
    url,
  };

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: true,
      icon: "/agent-ui/icon.svg",
      badge: "/agent-ui/icon.svg",
      data,
    })
  );
});

function matchesTargetApp(clientUrl, targetUrl) {
  try {
    const cu = new URL(clientUrl);
    if (cu.origin !== targetUrl.origin) return false;
    const targetIsPocketCall = targetUrl.pathname.startsWith("/pocket-call");
    const clientIsPocketCall = cu.pathname.startsWith("/pocket-call");
    if (targetIsPocketCall !== clientIsPocketCall) return false;
    return targetIsPocketCall || cu.pathname === "/" || cu.pathname === "/index.html";
  } catch {
    return false;
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const rawUrl = String(data.url || "/#agy");

  event.waitUntil(
    (async () => {
      let targetUrl;
      try {
        targetUrl = new URL(rawUrl, self.location.origin);
      } catch {
        targetUrl = new URL("/#agy", self.location.origin);
      }

      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      const exactMatch = windowClients.find((c) => matchesTargetApp(c.url, targetUrl));
      const sameOriginMatch = exactMatch || windowClients.find((c) => {
        try {
          return new URL(c.url).origin === targetUrl.origin;
        } catch {
          return false;
        }
      });

      if (sameOriginMatch) {
        try {
          sameOriginMatch.postMessage({
            type: "pocket-cloud:notification-open",
            url: targetUrl.href,
            pathname: targetUrl.pathname,
            search: targetUrl.search,
            hash: targetUrl.hash,
            data,
          });
        } catch {}

        try {
          if (!exactMatch && typeof sameOriginMatch.navigate === "function") {
            await sameOriginMatch.navigate(targetUrl.href);
          }
        } catch {}

        try {
          if (typeof sameOriginMatch.focus === "function") {
            await sameOriginMatch.focus();
          }
        } catch {}
        return;
      }

      if (typeof self.clients.openWindow === "function") {
        await self.clients.openWindow(targetUrl.href);
      }
    })()
  );
});
