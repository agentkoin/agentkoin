// AgentKoin Done service worker (AD-079): shows a push alert for a waiting request and opens it on tap. Scope /done/.
// Push payloads are encrypted to this browser (RFC 8291); they carry a title, a short line and a same-origin path.
self.addEventListener("push", (event) => {
  let d = {};
  try {
    d = event.data ? event.data.json() : {};
  } catch {
    d = {};
  }
  const url = typeof d.url === "string" && d.url.startsWith("/done/") ? d.url : "/done/app#home";
  event.waitUntil(self.registration.showNotification(String(d.title || "An agent is waiting for you").slice(0, 120), { body: String(d.body || "Review and answer.").slice(0, 200), tag: String(d.tag || "done").slice(0, 64), icon: "/done/assets/symbol.svg", data: { url }, requireInteraction: false }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url ?? "/done/app#home";
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) if (new URL(c.url).pathname === new URL(url, self.location.origin).pathname && "focus" in c) return c.focus();
    return self.clients.openWindow(url);
  })());
});
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
