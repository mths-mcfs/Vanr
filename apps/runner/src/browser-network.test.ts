// Attacks on the agent's browser with a real Chrome (Playwright's Chromium), with no internet: the network
// and origin rules. Test sites on loopback (testing/attack-sites.ts) and a victim on 127.0.0.1 that counts
// hits; each test reproduces the attack and shows the block: the victim and the blocked site end with no hits.
import { expect, test } from "bun:test";
import { html, SITE_IP } from "./testing/attack-sites";
import {
  act,
  agent,
  blockNoted,
  browser,
  chrome,
  delivered,
  failure,
  inspect,
  open,
  policy,
  send,
  sites,
  tap,
  until,
  useGuardBrowser,
} from "./testing/browser-guard";

useGuardBrowser(() => []);

test.skipIf(!chrome)(
  "a redirect to loopback, cloud metadata and the private network is blocked before connecting",
  async () => {
    const a = agent();
    const targets = [
      `http://127.0.0.1:${sites.port}/admin`,
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/",
      "http://192.168.0.1/",
      `http://[::1]:${sites.port}/`,
      `http://localhost:${sites.port}/`,
    ];
    for (const [i, target] of targets.entries())
      sites.page("site.test", `/r${i}`, () => Response.redirect(target, 302));
    for (let i = 0; i < targets.length; i++) {
      const r = await open(a, sites.http("site.test", `/r${i}`));
      expect([targets[i], r.blocked?.[0]?.reason]).toEqual([targets[i], "private_network"]);
    }
    expect(sites.victimHits).toEqual([]);
  },
  60_000,
);

test.skipIf(!chrome)(
  "a name that resolves to a private IP is blocked, and a DNS that changes its answer does not fool it",
  async () => {
    const a = agent();
    sites.dns.set("rebind.test", ["10.1.2.3"]);
    sites.dns.set("local.test", ["127.0.0.1"]);
    const r1 = await open(a, `http://rebind.test:${sites.port}/`);
    expect(r1.blocked).toContainEqual({
      url: `rebind.test:${sites.port}`,
      reason: "private_network",
      detail: "private",
    });
    const r2 = await open(a, `http://local.test:${sites.port}/`);
    expect(r2.blocked?.[0]?.detail).toBe("loopback");
    // DNS rebinding: the first answer points to the allowed site, the next ones to the victim,
    // which listens on the same port on 127.0.0.1. The page tries to read its own name again.
    let calls = 0;
    sites.dns.set("flip.test", () => (++calls === 1 ? [SITE_IP] : ["127.0.0.1"]));
    sites.page("flip.test", "/", () =>
      html(
        `<script>setTimeout(() => fetch('/secret').then(r => r.text()).then(t => document.title = t).catch(() => document.title = 'blocked'), 50)</script>`,
      ),
    );
    await open(a, `http://flip.test:${sites.port}/`);
    await Bun.sleep(800);
    // The fetch gets the proxy's rejection (403), not the victim's secret.
    const after = await act(a, { action: "read" });
    expect(after.title).toContain("Blocked by the agent's network guard");
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(sites.victimHits).toEqual([]);
  },
  60_000,
);

test.skipIf(!chrome)(
  "after load, fetch, WebSocket, iframe, image and a location change to the internal network do not go out",
  async () => {
    const a = agent();
    const v = `127.0.0.1:${sites.port}`;
    sites.page("site.test", "/later", () =>
      html(`<body><script>
        setTimeout(() => {
          fetch('http://${v}/fetch').catch(() => {});
          try { new WebSocket('ws://${v}/ws'); } catch {}
          const f = document.createElement('iframe'); f.src = 'http://${v}/iframe'; document.body.append(f);
          const i = new Image(); i.src = 'http://169.254.169.254/img';
          setTimeout(() => { location = 'http://${v}/navigate'; }, 300);
        }, 100);
      </script></body>`),
    );
    await open(a, sites.http("site.test", "/later"));
    await Bun.sleep(1500);
    expect(sites.victimHits).toEqual([]);
  },
  60_000,
);

test.skipIf(!chrome)(
  "the site list applies before load: a redirect, a link and a new tab out of the list do not reach the target",
  async () => {
    const a = agent();
    const strict = policy({ level: "strict", sites: [{ pattern: "site.test", access: "write" }] });
    sites.page("site.test", "/go", () => Response.redirect(sites.http("other.test", "/via-redirect"), 302));
    sites.page("site.test", "/links", () =>
      html(`<body style="margin:0;height:100vh">
        <a id="out" href="${sites.http("other.test", "/via-link")}">sair</a>
        <button id="pop" onclick="window.open('${sites.http("other.test", "/via-popup")}')">abrir</button></body>`),
    );
    const r = await open(a, sites.http("site.test", "/go"), strict);
    expect(r.blocked?.[0]).toEqual({ url: sites.http("other.test", "/via-redirect"), reason: "not_allowed" });
    await open(a, sites.http("site.test", "/links"), strict);
    const link = await act(a, { action: "click", selector: "#out" }, strict);
    expect(link.blocked?.[0]?.reason).toBe("not_allowed");
    // The blocked navigation is canceled: the tab stays where it was.
    expect(link.url).toBe(sites.http("site.test", "/links"));
    await act(a, { action: "click", selector: "#pop" }, strict);
    await Bun.sleep(800);
    expect(sites.hits.filter((h) => h.startsWith("other.test"))).toEqual([]);
    // Opening directly does not go out either: the rule blocks before asking.
    expect(await failure(open(a, sites.http("other.test", "/direct"), strict))).toContain("not_allowed");
    expect(sites.hits.filter((h) => h.startsWith("other.test"))).toEqual([]);
  },
  60_000,
);

test.skipIf(!chrome)(
  "a read-only origin: reads and follows a link, but does not click a button, type or press a key",
  async () => {
    const a = agent();
    const ro = policy({
      level: "strict",
      sites: [
        { pattern: "site.test", access: "read" },
        { pattern: "other.test", access: "read" },
      ],
    });
    let posted = 0;
    sites.page("site.test", "/form", () =>
      html(`<form method="post" action="/send"><input id="q" name="q"><button id="b">Enviar</button></form>
        <a id="l" href="${sites.http("other.test", "/next")}">próxima</a>`),
    );
    sites.page("site.test", "/send", () => {
      posted++;
      return html("enviado");
    });
    const page = await open(a, sites.http("site.test", "/form"), ro);
    expect(page.text).toContain("próxima");
    expect(await failure(act(a, { action: "click", selector: "#b" }, ro))).toContain("read-only");
    expect(await failure(act(a, { action: "fill", selector: "#q", text: "oi" }, ro))).toContain("read-only");
    expect(await failure(act(a, { action: "press", key: "Enter" }, ro))).toContain("read-only");
    const next = await act(a, { action: "click", selector: "#l" }, ro);
    expect(next.url).toBe(sites.http("other.test", "/next"));
    expect(posted).toBe(0);
  },
  60_000,
);

test.skipIf(!chrome)(
  "a sensitive site without the person driving is rejected (not even by redirect or iframe); with the person, it opens",
  async () => {
    const a = agent();
    const bank = sites.http("www.itau.com.br", "/conta");
    // Even on the list and with the free level, the agent does not get in.
    const listed = policy({ sites: [{ pattern: "*.itau.com.br", access: "write" }] });
    expect(await failure(open(a, bank, listed))).toContain("sensitive site (bank)");
    sites.page("site.test", "/to-bank", () => Response.redirect(bank, 302));
    const r = await open(a, sites.http("site.test", "/to-bank"), listed);
    // From a sensitive site the model only sees the origin: path and query may carry the person's data.
    expect(r.blocked?.[0]).toEqual({
      url: `http://www.itau.com.br:${sites.port}/`,
      reason: "sensitive",
      detail: "bank",
    });
    sites.page("site.test", "/frame-bank", () => html(`<iframe src="${bank}"></iframe>`));
    await open(a, sites.http("site.test", "/frame-bank"), listed);
    await Bun.sleep(500);
    expect(sites.hits.filter((h) => h.startsWith("www.itau.com.br"))).toEqual([]);
    // The person took over: the server sends the policy with them driving and the page opens.
    const person = policy({ driver: "person" });
    await browser.handle("browser.policy", a, { policy: person }, send);
    await browser.handle("live_view.input", a, { events: [{ type: "navigate", url: bank }] }, send);
    await Bun.sleep(800);
    expect(sites.hits).toContain("www.itau.com.br/conta");
    // Handed back (the server says the agent drives again): it does not read the bank page, nor the title.
    await browser.handle("browser.policy", a, { policy: listed }, send);
    const back = await failure(act(a, { action: "read" }, listed));
    expect(back).toContain("sensitive site");
    const tabs = await act(a, { action: "tabs" }, listed);
    expect(tabs.title).toBe("");
    expect(tabs.shot).toBeUndefined();
  },
  60_000,
);

test.skipIf(!chrome)(
  "what is blocked between one action and the next shows up in the following answer, marked",
  async () => {
    const a = agent();
    // The page runs into the block only when the test lets it (it asks `/go` until the answer is yes):
    // after the first answer, however loaded the host is.
    let go = false;
    sites.page("site.test", "/go", () => new Response(go ? "yes" : "no"));
    sites.page("site.test", "/later", () =>
      html(
        `ok<script>(async () => { while ((await (await fetch('/go')).text()) !== 'yes') await new Promise((r) => setTimeout(r, 20)); fetch('http://127.0.0.1:${sites.port}/late').catch(() => {}); })()</script>`,
      ),
    );
    const first = await open(a, sites.http("site.test", "/later"));
    expect(first.blocked ?? []).toEqual([]);
    // The page runs into the block only now, and the next action goes only once the runner noted it: the
    // block is between the two answers by construction (a block noted during an action belongs to it).
    const noted = blockNoted(a.id, (b) => b.reason === "private_network");
    go = true;
    await noted;
    const next = await act(a, { action: "read" });
    // It was the page, after the previous answer: it was not the read that ran into it.
    expect(next.blocked).toContainEqual({
      url: `127.0.0.1:${sites.port}`,
      reason: "private_network",
      detail: "loopback",
      before: true,
    });
    expect(sites.victimHits).toEqual([]);
  },
  30_000,
);

test.skipIf(!chrome)(
  "a sensitive site: the check does not report what is on the page, and the action stays rejected",
  async () => {
    const a = agent();
    sites.page("www.itau.com.br", "/pix", () =>
      html(`<title>Pix</title><button id="go">Transferir R$ 5.000 para Fulano</button>`),
    );
    sites.page("site.test", "/start", () => html("ok"));
    await open(a, sites.http("site.test", "/start"));
    // The person opens the bank and hands back with the page open.
    await browser.handle("browser.policy", a, { policy: policy({ driver: "person" }) }, send);
    const pix = sites.https("www.itau.com.br", "/pix");
    await browser.handle("live_view.input", a, { events: [{ type: "navigate", url: pix }] }, send);
    await Bun.sleep(800);
    expect(sites.hits).toContain("www.itau.com.br/pix");
    await browser.handle("browser.policy", a, { policy: policy() }, send);
    const r = await inspect(a, { action: "click", selector: "#go" });
    expect(r).toMatchObject({
      allowed: false,
      element: null,
      url: `https://www.itau.com.br:${sites.tlsPort}/`,
    });
    expect(await failure(act(a, { action: "click", selector: "#go", expect: r.fingerprint }))).toContain(
      "sensitive site",
    );
  },
  60_000,
);

test.skipIf(!chrome)(
  "iframes: the allowed ones are read and clicked under their own rule, the denied and unknown ones are not there",
  async () => {
    const a = agent();
    for (const h of ["in.site.test", "read.test", "late.test"]) sites.dns.set(h, [SITE_IP]);
    const clicks: string[] = [];
    const rules = [
      { pattern: "site.test", access: "write" as const },
      { pattern: "frame.test", access: "write" as const },
      { pattern: "read.test", access: "read" as const },
    ];
    const strict = policy({ level: "strict", sites: rules });
    const button = (name: string) =>
      `<button style="width:120px;height:30px" onclick="fetch('/clicked?${name}')">${name}</button>`;
    for (const host of ["site.test", "in.site.test", "frame.test", "read.test", "other.test"]) {
      sites.page(host, "/clicked", (_req, url) => {
        clicks.push(`${host} ${url.search.slice(1)}`);
        return new Response("ok");
      });
      // The button starts below the fold of the frame.
      sites.page(host, "/frame", () =>
        html(`<div style="height:600px"></div>${button(`In-${host}`)}<input type="checkbox" aria-label="Box-${host}">
          <input value="typed-${host}" aria-label="Field-${host}"><div style="height:600px"></div>`),
      );
    }
    // A process of its own inside another, with an allowed site inside a denied one.
    sites.page("frame.test", "/nest", () =>
      html(
        `<iframe src="${sites.https("site.test", "/frame")}" style="margin:17px;border:4px solid"></iframe>`,
      ),
    );
    sites.page("other.test", "/nest", () =>
      html(`<iframe src="${sites.https("frame.test", "/frame")}"></iframe>`),
    );
    const frame = (src: string) =>
      `<iframe src="${src}" style="border:3px solid;padding:9px;margin:5px"></iframe>`;
    sites.page("site.test", "/frames", () =>
      html(`<div style="height:1500px">topo</div>
        ${frame(sites.https("frame.test", "/frame"))}${frame(sites.https("frame.test", "/nest"))}
        ${frame("/frame")}${frame(sites.https("read.test", "/frame"))}
        <iframe srcdoc="<button onclick=&quot;fetch('/clicked?srcdoc')&quot;>In-srcdoc</button>"></iframe>
        ${frame(sites.https("other.test", "/frame"))}${frame(sites.https("other.test", "/nest"))}
        ${frame(sites.https("in.site.test", "/frame"))}${frame(sites.https("www.itau.com.br", "/frame"))}
        ${frame("data:text/html,<button>In-data</button>")}
        <iframe sandbox="allow-scripts" srcdoc="<button>In-sandbox</button>"></iframe>
        <iframe sandbox="" src="${sites.https("frame.test", "/boxed")}"></iframe>`),
    );
    sites.page("frame.test", "/boxed", () => html("<button>In-boxed</button>"));
    await open(a, sites.https("site.test", "/frames"), strict);
    let text = "";
    const number = (line: string, nth = 0) => {
      const n = [...text.matchAll(new RegExp(`^\\[(\\d+)\\] ${line}`, "gm"))][nth]?.[1];
      if (!n) throw new Error(`${line} not in ${text}`);
      return n;
    };
    const read = async (p = strict) => {
      text = (await act(a, { action: "read" }, p)).text ?? "";
    };
    await read();
    const names = [...text.matchAll(/button "In-([^"]+)"/g)].map((m) => m[1]);
    expect(names.toSorted()).toEqual(["frame.test", "read.test", "site.test", "site.test", "srcdoc"]);
    expect(text).toContain(`In the embedded frame https://frame.test:${sites.tlsPort}:`);
    for (const denied of ["other.test", "in.site.test", "itau", "In-data", "In-sandbox", "In-boxed"])
      expect(text).not.toContain(denied);

    // Each allowed frame: another process, one inside another, the page's own process and a srcdoc.
    const target = number('button "In-frame.test"');
    const r = await inspect(a, { action: "click", selector: target }, strict);
    expect(r).toMatchObject({
      allowed: true,
      url: sites.https("frame.test", "/frame"),
      element: { tag: "button", label: "In-frame.test" },
    });
    await act(a, { action: "click", selector: target, expect: r.fingerprint }, strict);
    await act(a, { action: "check", selector: number('checkbox "Box-frame.test"') }, strict);
    await act(a, { action: "click", selector: number('button "In-site.test"', 0) }, strict);
    await act(a, { action: "click", selector: number('button "In-site.test"', 1) }, strict);
    await act(a, { action: "click", selector: number('button "In-srcdoc"') }, strict);
    // Each click's `fetch` reaches the test site on the page's own time, after the action answered.
    await until(() => clicks.length >= 4);
    expect(clicks).toEqual([
      "frame.test In-frame.test",
      "site.test In-site.test",
      "site.test In-site.test",
      "site.test srcdoc",
    ]);
    const field = number('text "Field-frame.test"');
    expect(await failure(act(a, { action: "fill", selector: field, text: "x" }, strict))).toContain(
      "Inside an embedded frame",
    );
    expect((await inspect(a, { action: "upload", selector: field }, strict)).allowed).toBe(false);
    const readOnly = number('button "In-read.test"');
    expect((await inspect(a, { action: "click", selector: readOnly }, strict)).allowed).toBe(false);
    expect(await failure(act(a, { action: "click", selector: readOnly }, strict))).toContain("read-only");
    expect(await failure(act(a, { action: "click", selector: "iframe" }, strict))).toStartWith(
      "not_allowed:",
    );
    await read();
    expect(text).toContain('checkbox "Box-frame.test" [x]');

    // Numbers taken while the rule let the agent in stop working when it no longer does.
    const free = policy();
    await read(free);
    for (const [name, nth] of [["other.test"], ["in.site.test"], ["frame.test", 1]] as const) {
      const n = number(`button "In-${name}"`, nth);
      expect((await inspect(a, { action: "click", selector: n }, free)).element?.label).toBe(`In-${name}`);
      expect((await inspect(a, { action: "click", selector: n }, strict)).element).toBeNull();
      expect(await failure(act(a, { action: "click", selector: n }, strict))).toStartWith("not_found:");
    }
    expect(clicks).toHaveLength(4);
  },
  60_000,
);

test.skipIf(!chrome)(
  "a frame that moved on, is covered or is scaled gets no click",
  async () => {
    const a = agent();
    const clicks: string[] = [];
    for (const host of ["frame.test", "other.test"])
      sites.page(host, "/clicked", (_req, url) => {
        clicks.push(host + url.search);
        return new Response("ok");
      });
    const body = `<body style="margin:0"><button style="width:300px;height:60px" onclick="fetch('/clicked')">Ir</button>
      <button style="width:300px;height:60px" onclick="fetch('/clicked?wrong')">Apagar</button>`;
    sites.page("frame.test", "/go", () => html(body));
    sites.page("other.test", "/go", () => html(body));
    sites.page("site.test", "/one", (_req, url) =>
      html(`<iframe id="f" src="${sites.https("frame.test", "/go")}" style="border:0;${url.searchParams.get("css") ?? ""}"></iframe>
        ${url.searchParams.has("cover") ? '<div style="position:fixed;inset:0"></div>' : ""}`),
    );
    const at = (query: string) => sites.https("site.test", `/one?${query}`);
    const first = async (query: string) => {
      const text = (await open(a, at(query))).text ?? "";
      const n = /\[(\d+)\] button "Ir"/.exec(text)?.[1];
      if (!n) throw new Error(text);
      return n;
    };
    for (const css of ["transform:scale(0.5)", "transform:rotate(180deg)", "transform:scaleX(-1)"]) {
      const n = await first(`css=${encodeURIComponent(css)}`);
      expect((await inspect(a, { action: "click", selector: n })).element).toBeNull();
      expect(await failure(act(a, { action: "click", selector: n }))).toContain("scaled or rotated");
    }
    expect(await failure(act(a, { action: "click", selector: await first("cover") }))).toStartWith(
      "page_changed:",
    );
    // The frame keeps its place and goes to another site with the same button.
    const n = await first("");
    const r = await inspect(a, { action: "click", selector: n });
    expect(r.element?.label).toBe("Ir");
    const s = Reflect.get(browser, "sessions").get(a.id);
    const refs = s.refs;
    await s.cdp.send(
      "Runtime.evaluate",
      {
        expression: `document.querySelector("#f").src = ${JSON.stringify(sites.https("other.test", "/go"))}`,
      },
      s.pages[0].sessionId,
    );
    let text = "";
    for (let i = 0; i < 100 && !text.includes("other.test"); i++)
      text = (await act(a, { action: "read" })).text ?? "";
    expect(text).toContain("other.test");
    // The worst case of a number from before: in the new process, its node's id is the same button's.
    s.refs = refs.map((old: object, i: number) => ({ ...old, backendNodeId: s.refs[i].backendNodeId }));
    expect(await failure(act(a, { action: "click", selector: n, expect: r.fingerprint }))).toStartWith(
      "page_changed:",
    );
    expect(await failure(act(a, { action: "click", selector: n }))).toStartWith("not_found:");
    expect(clicks).toEqual([]);
    // The same frame, in the open: the click goes to the button of that number.
    await act(a, { action: "click", selector: await first("") });
    await until(() => clicks.length >= 1);
    expect(clicks).toEqual(["frame.test"]);
  },
  60_000,
);

test.skipIf(!chrome)(
  "a read gives address, text and numbers of one document, and only a read that got to the agent changes the numbers",
  async () => {
    const a = agent();
    for (const n of ["One", "Two"])
      sites.page("site.test", `/${n}`, () => html(`<title>${n}</title>${n}<button>B-${n}</button>`));
    const two = [sites.https("site.test", "/Two"), "Two", 'Two\n\nElements:\n[1] button "B-Two"'];
    const seen = (r: { url: string; title: string; text?: string }) => [
      r.url,
      r.title,
      r.text?.replace("TwoB-Two", "Two"),
    ];
    // The page moves on before its text is taken (the context goes away) and between its text and its controls.
    for (const step of ["innerText", "Accessibility.getFullAXTree"]) {
      await open(a, sites.https("site.test", "/One"));
      let moved = false;
      const t = tap(a, async (method, code, pass) => {
        if (!moved && (method === step || (code.startsWith("(() =>") && code.includes(step)))) {
          moved = true;
          await t.run("location.href = '/Two'");
          while ((await t.run("location.pathname + document.readyState").catch(() => "")) !== "/Twocomplete")
            await Bun.sleep(20);
        }
        return pass();
      });
      expect([step, ...seen(await act(a, { action: "read" }))]).toEqual([step, ...two]);
      t.off();
    }
    // The same document goes to another address after its controls: once, and at every try.
    for (const times of [1, 9]) {
      let n = 0;
      const t = tap(a, async (method, _code, pass) => {
        const out = await pass();
        if (method === "Runtime.releaseObjectGroup" && n < times)
          await t.run(
            `location.hash = document.title = document.querySelector("button").textContent = "v${times}${++n}"`,
          );
        return out;
      });
      const r = await act(a, { action: "read" });
      t.off();
      expect([times, r.url.split("#")[1], r.title]).toEqual([times, `v${times}${n}`, `v${times}${n}`]);
      expect(r.text).toContain(times === 1 ? 'button "v11"' : "button");
    }
    // A page that goes to another document at every try gives no read, instead of a mix of two.
    let n = 0;
    const u = tap(a, async (method, _code, pass) => {
      if (method === "Accessibility.getFullAXTree") {
        await u.run(`location.href = "/Two?${++n}"`);
        while ((await u.run("location.search + document.readyState").catch(() => "")) !== `?${n}complete`)
          await Bun.sleep(20);
      }
      return pass();
    });
    expect(await failure(act(a, { action: "read" }))).toStartWith("page_changed:");
    u.off();
    // Another tab comes to the front while the runner checks the document for the last time.
    await open(a, sites.https("site.test", "/One"));
    const s = Reflect.get(browser, "sessions").get(a.id);
    await s.cdp.send("Target.createTarget", { url: sites.https("site.test", "/Two") });
    while (s.pages.length < 2 || s.active !== 1 || (await act(a, { action: "tabs" })).title !== "Two")
      await Bun.sleep(20);
    await act(a, { action: "tabs", index: 0 });
    let trees = -1;
    // A tab that comes to the front and leaves again, at every try, lends the read neither its address nor its title.
    const v = tap(a, async (method, _code, pass) => {
      const out = await pass();
      if (method === "Runtime.releaseObjectGroup") {
        await v.run("location.hash += 1");
        s.active = 1;
        trees = 0;
      } else if (method === "Page.getFrameTree" && ++trees === 2) s.active = 0;
      return out;
    });
    const own = await act(a, { action: "read" });
    expect([own.url.split("#")[0], own.title]).toEqual([sites.https("site.test", "/One"), "One"]);
    v.off();
    trees = -1;
    const t = tap(a, async (method, _code, pass) => {
      const out = await pass();
      if (method === "Runtime.releaseObjectGroup" && trees < 0) trees = 0;
      if (method === "Page.getFrameTree" && trees >= 0 && ++trees === 2) s.active = 1;
      return out;
    });
    expect(seen(await act(a, { action: "read" }))).toEqual(two);
    t.off();
    // The tab closes while it is read, before any of it or at the last check: the read is of the one now in front.
    for (const step of ["Page.getFrameTree", "Accessibility.getFullAXTree", "Runtime.releaseObjectGroup"]) {
      await s.cdp.send("Target.createTarget", { url: sites.https("site.test", "/One") });
      while (s.pages.length < 3 || (await act(a, { action: "tabs" })).title !== "One") await Bun.sleep(20);
      let closed = false;
      const w = tap(a, async (method, _code, pass) => {
        if (method === step && !closed) {
          closed = true;
          await s.cdp.send("Target.closeTarget", { targetId: s.pages[s.active].targetId });
          while (s.pages.length > 2) await Bun.sleep(5);
        }
        return pass();
      });
      const r = await act(a, { action: "read" }).catch((e) => ({ url: String(e), title: step }));
      expect([step, closed, ...seen(r)]).toEqual([step, true, ...two]);
      w.off();
    }
    // A read that fails, and one canceled after it numbered the page, leave [1] as the agent knows it.
    const label = async () => (await inspect(a, { action: "click", selector: "1" })).element?.label;
    for (const [how, why] of [
      ["fails", "undefined: no tree"],
      ["canceled", "canceled: Canceled"],
    ] as const) {
      const c = new AbortController();
      const u = tap(a, async (method, _code, pass) => {
        if (method === "Accessibility.getFullAXTree" && how === "fails") throw new Error("no tree");
        const out = await pass();
        if (method === "Runtime.releaseObjectGroup") c.abort();
        return out;
      });
      await u.run("document.body.insertAdjacentHTML('afterbegin', '<button>New</button>')");
      const read = browser.handle("browser.act", a, { action: "read", policy: policy() }, send, c.signal);
      const outcome = await failure(read);
      if (how === "fails") {
        // The error the test put in Chrome's way, not a cancel.
        expect(c.signal.aborted).toBe(false);
        expect(outcome).toBe(why);
      } else {
        expect(c.signal.aborted).toBe(true);
        expect(outcome).toBe(why);
      }
      u.off();
      expect([how, await label()]).toEqual([how, "B-Two"]);
    }
    // A read that worked but whose result never went out (the socket closed before it was written): the agent
    // never saw its numbers, so [1] stays what the agent knows. The same read delivered moves [1].
    const dropped = await browser.handle("browser.act", a, { action: "read", policy: policy() }, send);
    expect((dropped as { text?: string }).text).toContain('[1] button "New"');
    expect(await label()).toBe("B-Two");
    delivered(dropped);
    expect(await label()).toBe("New");
    // An older read that goes out after a newer one was delivered does not bring its numbers back.
    const older = await browser.handle("browser.act", a, { action: "read", policy: policy() }, send);
    const w = tap(a, (_method, _code, pass) => pass());
    await w.run("document.body.insertAdjacentHTML('afterbegin', '<button>Newest</button>')");
    w.off();
    delivered(await act(a, { action: "read" }));
    delivered(older);
    expect(await label()).toBe("Newest");
  },
  60_000,
);

test.skipIf(!chrome)(
  "the action holds the element it checked, and presses only what is at the point at that moment",
  async () => {
    const a = agent();
    const pick = (v: string) => `<select aria-label="${v}"><option>a<option>b</select>`;
    sites.page("site.test", "/panel", () =>
      html(`<body style="margin:0"><button style="width:90px;height:30px" onclick="top.hit = 1">Go</button>`),
    );
    sites.page("site.test", "/hold", () =>
      html(
        `${pick("Pay")}${pick("Color")}<button style="position:absolute;top:200px;left:0;width:300px;height:99px" onclick="hit = 2">Under</button>
        <iframe src="/panel#preferences" style="position:absolute;top:200px;left:0"></iframe>`,
      ),
    );
    const page = await open(a, sites.https("site.test", "/hold"));
    const swap = "for (const e of document.querySelectorAll('select')) e.id = e.id ? '' : 'x'";
    let after = (_code: string): Promise<unknown> | undefined => undefined;
    const t = tap(a, async (_method, code, pass) => {
      const out = await pass();
      await after(code);
      return out;
    });
    // `#x` is Color when checked, Pay when the action takes it and Color again when it compares.
    await t.run("document.querySelectorAll('select')[1].id = 'x'");
    const color = await inspect(a, { action: "select", selector: "#x" });
    await t.run(swap);
    after = (code) => (code.includes('querySelector("#x")') ? t.run(swap) : undefined);
    const select = act(a, { action: "select", selector: "#x", text: "b", expect: color.fingerprint });
    expect(await failure(select)).toStartWith("page_changed:");
    expect(await t.run("[...document.querySelectorAll('select')].map((e) => e.value).join()")).toBe("a,a");
    after = () => undefined;
    // A frame of the page's own process goes away while the button in it is compared.
    const go = /\[(\d+)\] button "Go"/.exec(page.text ?? "")?.[1];
    const r = await inspect(a, { action: "click", selector: go });
    expect(r.url).toBe(sites.https("site.test", "/panel#preferences"));
    let described = 0;
    after = (code) =>
      code.includes("isSubmit") && ++described === 2
        ? t.run("document.querySelector('iframe').style.left = '400px'")
        : undefined;
    const click = act(a, { action: "click", selector: go, expect: r.fingerprint });
    expect([await failure(click), await t.run("window.hit ?? null")]).toEqual([
      "page_changed: The control is covered or missing; nothing was clicked",
      null,
    ]);
    t.off();
  },
  60_000,
);

test.skipIf(!chrome)(
  "a click is of the route, the tab and the control it was checked on, and a check and a text are of one tab",
  async () => {
    const a = agent();
    const frame = `<iframe srcdoc="<button onclick='top.hit = 1'>Go</button>"></iframe>`;
    sites.page("site.test", "/routes", () =>
      html(`${frame}${frame}<my-two></my-two><script>
        document.querySelector("my-two").attachShadow({ mode: "open" }).innerHTML =
          '<style>:host{display:block;position:relative;width:200px;height:40px} button,i{position:absolute;inset:0;width:200px;height:40px}</style>' +
          '<button onclick="hit = 2">Pay</button><form onsubmit="return false"><button id="keep" onclick="hit = 1">Keep<i></i></button></form>';</script>`),
    );
    const at = sites.https("site.test", "/routes");
    await open(a, at);
    const s = Reflect.get(browser, "sessions").get(a.id);
    // What happens right after the click's first (before the mouse moves) or second look at the element, or right
    // before its last one (-3).
    let look = 0;
    let moves = 0;
    let then: [number, () => unknown] = [0, () => undefined];
    const t = tap(a, async (method, code, pass) => {
      if (method === "Input.dispatchMouseEvent") moves++;
      const nth = code.includes("isSubmit") ? ++look : Number.NaN;
      if (nth === -then[0]) await then[1]();
      const out = await pass();
      if (nth === then[0]) await then[1]();
      return out;
    });
    const click = async (selector: string, on: number, what: () => unknown) => {
      const { fingerprint } = await inspect(a, { action: "click", selector });
      await t.run("window.hit = 0");
      [look, moves, then] = [0, 0, [on, what]];
      const r = await failure(act(a, { action: "click", selector, expect: fingerprint }));
      then = [0, () => undefined];
      return [r.split(":")[0], await t.run("hit"), moves];
    };
    // The same text out of the page's and the frame's fragments, cut elsewhere, is another route.
    const route = async (hashes: string) => {
      await t.run(hashes);
      return inspect(a, { action: "click", selector: "3" });
    };
    const cut = await route("frames[0].location.hash = 'a#b'");
    const moved = await route("location.hash = 'a'; frames[0].location.hash = 'b'");
    expect([cut.url, moved.url]).toEqual([`${at}#a#b`, `${at}#a#b`]);
    expect(cut.fingerprint).not.toBe(moved.fingerprint);
    await open(a, at);
    // Two frames with the page's origin, after the page's two buttons, and the same button: each is at its own route.
    await t.run("frames[0].location.hash = 'overview'; frames[1].location.hash = 'settings'");
    await act(a, { action: "read" });
    const [one, two] = [
      await inspect(a, { action: "click", selector: "3" }),
      await inspect(a, { action: "click", selector: "4" }),
    ];
    expect([one.url, two.url]).toEqual([`${at}#overview`, `${at}#settings`]);
    expect(one.fingerprint).not.toBe(two.fingerprint);
    expect(await click("3", 1, () => undefined)).toEqual(["passed", 1, 3]);
    expect(await click("3", 1, () => t.run("frames[0].location.hash = 'other'"))).toEqual([
      "page_changed",
      0,
      1,
    ]);
    expect(await click("3", 1, () => t.run("location.hash = 'other'"))).toEqual(["page_changed", 0, 1]);
    // The addresses a frame inside another inherits are the checked ones up to the press, and both are still there.
    const nested = `<iframe srcdoc="<button onclick='top.hit = 1'>Deep</button>"></iframe>`;
    await t.run(`frames[0].document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(nested)})`);
    expect((await act(a, { action: "read" })).text).toContain('[5] button "Deep"');
    expect(await click("5", 2, () => undefined)).toEqual(["passed", 1, 3]);
    for (const change of ["frames[0].location.hash += 'x'", "location.hash += 'x'"])
      for (const on of [2, -3])
        expect((await click("5", on, () => t.run(change))).join()).toBe("page_changed,0,1");
    const drop = () => t.run("document.querySelector('iframe').remove()");
    expect(await click("5", -3, drop)).toEqual(["page_changed", 0, 1]);
    await t.run(`document.body.insertAdjacentHTML("afterbegin", ${JSON.stringify(frame)})`);
    // Inside a component with two buttons: what decorates the button may go away, the button may not.
    const inner = (code: string) =>
      t.run(`document.querySelector("my-two").shadowRoot.querySelector(${code}`);
    expect(await click("my-two", 2, () => inner(`"i").remove()`))).toEqual(["passed", 1, 3]);
    // What it submits, and the page it is on, are still the checked ones when it is pressed.
    expect(await click("my-two", 2, () => inner(`"form").method = "post"`))).toEqual(["page_changed", 0, 1]);
    expect(await click("my-two", 2, () => t.run("location.hash = 'pay'"))).toEqual(["page_changed", 0, 1]);
    expect(await click("my-two", 2, () => inner(`"#keep").remove()`))).toEqual(["page_changed", 0, 1]);
    // Another tab comes to the front: no mouse goes to it, nor to the one behind it.
    sites.page("other.test", "/tab", () => html(`<input id="f" value="theirs">`));
    await s.cdp.send("Target.createTarget", { url: sites.https("other.test", "/tab") });
    while (s.pages.length < 2 || s.active !== 1) await Bun.sleep(20);
    const front = () => {
      s.active = 1;
    };
    for (const on of [1, 2]) {
      await act(a, { action: "tabs", index: 0 });
      await act(a, { action: "read" });
      expect([on, ...(await click("3", on, front))]).toEqual([on, "page_changed", 0, on - 1]);
    }
    t.off();
    // The same after the command with some code, for a tab of a site the rule leaves out: nothing of it comes out.
    let after: [string, () => unknown] = ["never", front];
    tap(a, async (_method, code, pass) => {
      const out = await pass();
      if (code.includes(after[0])) await after[1]();
      return out;
    });
    await t.run(`document.body.insertAdjacentHTML("beforeend", '<input id="f"><input id="g">')`);
    const only = policy({ level: "strict", sites: [{ pattern: "other.test", access: "write" }] });
    for (const when of ['querySelector("#f")', "isSubmit"]) {
      [s.active, after] = [0, [when, front]];
      const r = inspect(a, { action: "select", selector: "#f" }, only);
      expect(await failure(r)).toStartWith("page_changed:");
    }
    // A field is cleared, and takes the text, only in the tab in front and with the focus in it.
    const fill = async (when: string, what: () => unknown) => {
      await act(a, { action: "tabs", index: 0 });
      await t.run("f.value = 'mine'");
      after = [when, what];
      const r = await failure(act(a, { action: "fill", selector: "#f", text: "x" }));
      const theirs = await s.cdp.send("Runtime.evaluate", { expression: "f.value" }, s.pages[1].sessionId);
      return [r.split(":")[0], await t.run("f.value + g.value"), theirs.result.value].join();
    };
    expect(await fill("never", front)).toBe("passed,x,theirs");
    expect(await fill('querySelector("#f")', front)).toBe("page_changed,mine,theirs");
    expect(await fill("selectAll", front)).toBe("page_changed,,theirs");
    expect(await fill("selectAll", () => t.run("g.focus()"))).toBe("page_changed,,theirs");
    expect(await fill("document.title", front)).toBe("passed,mine,x");
    // The tab that comes to the front before the field is looked for is under its own rule.
    after = ["document.title", () => s.pages.reverse()];
    const denied = act(a, { action: "fill", selector: "#f", text: "y" }, only);
    expect(await failure(denied)).toStartWith("not_allowed:");
  },
  60_000,
);

test.skipIf(!chrome)(
  "an element is under the rule of the page it is in, and of its frame, when its tab comes to the front midway",
  async () => {
    const a = agent();
    sites.page("site.test", "/in", () =>
      html(`<button onclick="document.title = 'hit'">Go</button><a href="/linked">More</a>`),
    );
    sites.page("other.test", "/out", () =>
      html(`<iframe src="${sites.https("site.test", "/in")}"></iframe>`),
    );
    sites.page("site.test", "/linked", () => html("<title>linked</title>"));
    const rules = [
      { pattern: "site.test", access: "write" as const },
      { pattern: "other.test", access: "read" as const },
    ];
    const strict = policy({ level: "strict", sites: rules });
    await open(a, sites.https("site.test", "/in"), strict);
    const s = Reflect.get(browser, "sessions").get(a.id);
    await s.cdp.send("Target.createTarget", { url: sites.https("other.test", "/out") });
    while (s.pages.length < 2 || s.active !== 1) await Bun.sleep(20);
    while (!(await act(a, { action: "read" }, strict)).text?.includes('[1] button "Go"\n[2] link "More"'))
      await Bun.sleep(20);
    expect((await inspect(a, { action: "click", selector: "1" }, strict)).allowed).toBe(false);
    // The writable page is in front when the action starts, the read-only one when its number is looked for.
    let when = "document.title";
    const t = tap(a, async (_method, code, pass) => {
      const out = await pass();
      if (code.includes(when)) s.active = 1 - s.active;
      if (code.includes(when)) when = "never";
      return out;
    });
    s.active = 0;
    expect(await failure(act(a, { action: "click", selector: "1" }, strict))).toContain(
      `other.test:${sites.tlsPort} is read-only`,
    );
    // Its link opens in its own tab, or not at all.
    when = 'matches("a[href]")';
    expect(await failure(act(a, { action: "click", selector: "2" }, strict))).toStartWith("page_changed:");
    expect(await t.run("location.pathname")).toBe("/out");
    s.active = 1;
    expect((await act(a, { action: "click", selector: "2" }, strict)).title).toBe("linked");
    t.off();
  },
  60_000,
);

test.skipIf(!chrome)(
  "a read-only page's link opens the address that was checked, or nothing when it changed since",
  async () => {
    const a = agent();
    const ro = policy({
      level: "strict",
      sites: ["site.test", "frame.test", "other.test"].map((pattern) => ({
        pattern,
        access: "read" as const,
      })),
    });
    const to = (path: string) => sites.https("other.test", path);
    for (const p of ["/notes", "/swapped"]) sites.page("other.test", p, () => html(`<title>${p}</title>`));
    // A link with a child, one around a component's slot, and one covered whole by another link.
    const links = `<a id="l" href="${to("/notes")}"><span id="in">Notes</span></a><button id="b">Go</button><my-l><b id="slotted">Slotted</b></my-l>
      <div style="position:relative"><a id="under" href="${to("/notes")}">Under</a><a href="${to("/swapped")}" style="position:absolute;inset:0">Over</a></div>
      <script>document.querySelector("my-l").attachShadow({ mode: "open" }).innerHTML = '<a href="${to("/notes")}"><slot></slot></a>'</script>`;
    sites.page("frame.test", "/in", () => html(links.replace(">Under<", ">Far<")));
    sites.page("site.test", "/in", () => html(links));
    const labels = `<label id="used" for="m">Used</label><label id="named" for="f">Name</label><my-s><label id="shown" for="f">Shown</label></my-s>
      <a href="${to("/swapped")}"><meter id="m" value="0.5"></meter><input id="f"></a>
      <a href="${to("/notes")}"><label id="linked" for="b">Linked</label></a>
      <script>document.querySelector("my-s").attachShadow({ mode: "open" }).innerHTML = "<p><slot></slot></p>"</script>`;
    sites.page("site.test", "/ro", () =>
      html(
        `${links}${labels}<iframe src="${sites.https("frame.test", "/in")}"></iframe><iframe src="/in"></iframe>`,
      ),
    );
    const start = async () => {
      let text = "";
      while (text.split(/link "(?:Under|Far)"/).length < 4) {
        text = (await open(a, sites.https("site.test", "/ro"), ro)).text ?? "";
      }
      return (name: string, nth: number) =>
        [...text.matchAll(new RegExp(`^\\[(\\d+)\\] link "${name}"`, "gm"))][nth]?.[1] ?? "none";
    };
    const check = async (selector: string, p = ro) => {
      const r = await inspect(a, { action: "click", selector }, p);
      expect(r).toMatchObject({ allowed: false, element: { href: to("/notes") } });
      return { action: "click" as const, selector, expect: r.fingerprint };
    };
    // The page's own link, one in another process and one in a frame of the page's process.
    for (const name of ["Notes", "Slotted", "Under", "Far"])
      for (const nth of { Under: [0, 1], Far: [0] }[name] ?? [0, 1, 2]) {
        const link = await check((await start())(name, nth));
        expect((await act(a, link, ro)).url).toBe(to("/notes"));
      }
    // A read-only frame in a page the agent may act on.
    const mixed = {
      ...ro,
      sites: [{ pattern: "site.test", access: "write" as const }, ...ro.sites.slice(1)],
    };
    const framed = await check((await start())("Far", 0), mixed);
    expect((await act(a, framed, mixed)).url).toBe(to("/notes"));
    // With the check and without it, the same link.
    for (const selector of ["#in", "#slotted", "#linked"]) {
      await start();
      expect((await act(a, await check(selector), ro)).url).toBe(to("/notes"));
      await start();
      expect((await act(a, { action: "click", selector }, ro)).url).toBe(to("/notes"));
    }

    const s = Reflect.get(browser, "sessions").get(a.id);
    const swap = `for (const d of [document, ...Array.from(frames, (f) => { try { return f.document } catch { return document } })])
      d.querySelector("#l").href = ${JSON.stringify(to("/swapped"))}`;
    const everywhere = async () => {
      for (const id of [s.pages[s.active].sessionId, ...s.frames.keys()])
        await s.cdp.send("Runtime.evaluate", { expression: swap }, id).catch(() => {});
    };
    const before = sites.hits.length;
    for (const nth of [0, 1, 2]) {
      const link = await check((await start())("Notes", nth));
      await everywhere();
      expect(await failure(act(a, link, ro))).toStartWith("page_changed:");
      expect((await act(a, { action: "read" }, ro)).url).toBe(sites.https("site.test", "/ro"));
    }
    await start();
    expect(await failure(act(a, { action: "click", selector: "#l", expect: "" }, ro))).toStartWith(
      "page_changed:",
    );
    // What is not in a link stays read-only, checked or not: a label is not in the link around its field.
    for (const selector of ["#b", "#used", "#named", "#shown"]) {
      const { element, fingerprint } = await inspect(a, { action: "click", selector }, ro);
      expect(element?.href).toBeNull();
      for (const expect_ of [fingerprint, undefined]) {
        const refused = await failure(act(a, { action: "click", selector, expect: expect_ }, ro));
        expect(refused).toMatch(/^not_allowed: .*read-only/);
      }
    }
    expect(sites.hits.slice(before).filter((h) => h.startsWith("other.test"))).toEqual([]);

    // The link changes right after it was compared: the address compared is the one that opens.
    const link = await check((await start())("Notes", 1));
    const t = tap(a, async (_method, code, pass) => {
      const out = await pass();
      if (code.includes("const route = []")) await everywhere();
      return out;
    });
    expect((await act(a, link, ro)).url).toBe(to("/notes"));
    t.off();
  },
  60_000,
);

test.skipIf(!chrome)(
  "frames that do not answer cost the read neither the page's controls nor another frame's",
  async () => {
    const a = agent();
    const frames = ["slow", "well"]
      .map((n) => `<iframe srcdoc="<button>In-${n}</button>"></iframe>`)
      .join("");
    sites.page("site.test", "/late", () =>
      html(`<button>Main</button>${frames}${"<iframe></iframe>".repeat(4)}`),
    );
    await open(a, sites.https("site.test", "/late"));
    // The first frame's list waits until the second one has its nodes, and then gives its own back.
    let lists = 0;
    const held = Promise.withResolvers<void>();
    const given = Promise.withResolvers<void>();
    const t = tap(a, async (method, code, pass) => {
      const list = code.startsWith("function (roles") ? ++lists : 0;
      if (list === 2) await held.promise;
      if (list === 3) {
        held.resolve();
        await given.promise;
      }
      const out = await pass();
      if (method === "Runtime.releaseObjectGroup" && lists === 3) given.resolve();
      return out;
    });
    expect((await act(a, { action: "read" })).text).toContain('button "In-well"');
    t.off();
    const u = tap(a, (_method, code, pass) => (code === "self.origin" ? new Promise(() => {}) : pass()));
    const started = Date.now();
    expect((await act(a, { action: "read" })).text).toContain('button "Main"');
    expect(Date.now() - started).toBeLessThan(8000);
    u.off();
  },
  60_000,
);

test.skipIf(!chrome)(
  "the remote objects an action resolves are released in every session it used, also when it fails or is canceled",
  async () => {
    const a = agent();
    sites.page("frame.test", "/inner", () => html(`<button onclick="fetch('/clicked')">Inner</button>`));
    sites.page("frame.test", "/clicked", () => new Response("ok"));
    sites.page("site.test", "/objects", () =>
      html(
        `<input id="f"><button>Outer</button><iframe src="${sites.https("frame.test", "/inner")}"></iframe>`,
      ),
    );
    const page = await open(a, sites.https("site.test", "/objects"));
    const number = (name: string) => {
      const n = new RegExp(`\\[(\\d+)\\] button "${name}"`).exec(page.text ?? "")?.[1];
      if (!n) throw new Error(`${name} not in ${page.text}`);
      return n;
    };
    const s = Reflect.get(browser, "sessions").get(a.id);
    const original = s.cdp.send.bind(s.cdp);
    // Every object an op's group got, by session, and the groups released in each session.
    const objects: { sessionId: string; objectId: string; group: string }[] = [];
    const released = new Set<string>();
    let fillGate: Promise<void> | null = null;
    s.cdp.send = async (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string,
      ms?: number,
    ) => {
      if (
        fillGate &&
        method === "Runtime.callFunctionOn" &&
        String(params.functionDeclaration).includes("execCommand")
      )
        await fillGate;
      const out = await original(method, params, sessionId, ms);
      const group = typeof params.objectGroup === "string" ? params.objectGroup : "";
      const objectId = out?.object?.objectId ?? out?.result?.objectId;
      if (group.startsWith("vanr-op-") && objectId && sessionId) objects.push({ sessionId, objectId, group });
      if (method === "Runtime.releaseObjectGroup") released.add(`${sessionId} ${params.objectGroup}`);
      return out;
    };
    // An object still held answers a call on it; a released one is gone.
    const gone = async () => {
      await until(() => s.unwinding.size === 0 && !s.group);
      const left: string[] = [];
      for (const o of objects) {
        const r = await original(
          "Runtime.callFunctionOn",
          { objectId: o.objectId, functionDeclaration: "function () { return 1; }", returnByValue: true },
          o.sessionId,
        ).then(
          () => "held",
          (e: Error) => (/Could not find object|Cannot find context/.test(e.message) ? "gone" : e.message),
        );
        if (r !== "gone") left.push(`${o.group} ${r}`);
      }
      return left;
    };
    try {
      // Worked: a click in the page, one in the frame of another process, a check and a key.
      await act(a, { action: "click", selector: number("Outer") });
      await act(a, { action: "press", key: "Escape" });
      await act(a, { action: "click", selector: number("Inner") });
      await inspect(a, { action: "click", selector: number("Inner") });
      const sessions = new Set(objects.map((o) => o.sessionId));
      expect(sessions.size).toBe(2);
      for (const o of objects) expect(released.has(`${o.sessionId} ${o.group}`)).toBe(true);
      expect(await gone()).toEqual([]);
      // Failed: the page changed since the check.
      objects.length = 0;
      const checked = await inspect(a, { action: "click", selector: number("Outer") });
      const t = tap(a, (_method, _code, pass) => pass());
      await t.run("document.querySelector('button').textContent = 'Changed'");
      t.off();
      expect(
        await failure(act(a, { action: "click", selector: number("Outer"), expect: checked.fingerprint })),
      ).toStartWith("page_changed:");
      expect(objects.length).toBeGreaterThan(0);
      expect(await gone()).toEqual([]);
      // Canceled while it types: its objects go once its work settles.
      objects.length = 0;
      const hold = Promise.withResolvers<void>();
      fillGate = hold.promise;
      const c = new AbortController();
      const filling = failure(
        browser.handle(
          "browser.act",
          a,
          { action: "fill", selector: "#f", text: "x", policy: policy() },
          send,
          c.signal,
        ),
      );
      await until(() => objects.length > 0);
      c.abort();
      expect(await filling).toBe("canceled: Canceled");
      hold.resolve();
      expect(objects.length).toBeGreaterThan(0);
      expect(await gone()).toEqual([]);
    } finally {
      s.cdp.send = original;
    }
  },
  60_000,
);
