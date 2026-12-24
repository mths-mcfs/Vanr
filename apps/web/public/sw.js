// Service worker for PWA installability and Web Push notifications.
// Intentionally avoids fetch caching so SPA deployments always serve fresh assets.

function safeUrl(raw, origin) {
  if (typeof raw !== "string" || raw.length === 0) return "/";
  if (raw.startsWith("//") || raw.includes("\\")) return "/";
  try {
    const base = new URL(origin);
    if (base.protocol !== "https:" && base.protocol !== "http:") return "/";
    const parsed = new URL(raw, base);
    if (parsed.origin !== base.origin) return "/";
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "/";
    if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) return "/";
    const relative = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    if (new URL(relative, base).origin !== base.origin) return "/";
    return relative;
  } catch {
    return "/";
  }
}

function parsePayload(data) {
  if (!data) return {};
  try {
    const parsed = data.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    try {
      const text = data.text();
      return typeof text === "string" ? { body: text } : {};
    } catch {
      return {};
    }
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const payload = parsePayload(event.data);
  const title = typeof payload.title === "string" && payload.title.trim() ? payload.title : "Vanr";
  const options = {
    body: typeof payload.body === "string" ? payload.body : "",
    icon: "/icons/icon-192.png",
    data: { url: safeUrl(payload.url, self.location.origin) },
  };
  if (typeof payload.tag === "string" && payload.tag.length > 0) options.tag = payload.tag;
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = safeUrl(event.notification.data?.url, self.location.origin);
  const fallback = new URL("/", self.location.origin).href;
  let target = fallback;
  try {
    const resolved = new URL(path, self.location.origin);
    if (resolved.origin === self.location.origin) target = resolved.href;
  } catch {
    target = fallback;
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
      const sameOrigin = windows.filter((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });
      const existing = sameOrigin.find((client) => client.url === target) ?? sameOrigin[0];
      if (existing) {
        if (existing.url !== target) {
          if (typeof existing.navigate !== "function") {
            return self.clients.openWindow(target);
          }
          await existing.navigate(target).catch(() => {});
        }
        return existing.focus();
      }
      return self.clients.openWindow(target);
    }),
  );
});
