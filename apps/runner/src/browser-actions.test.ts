// Attacks on the agent's browser with a real Chrome (Playwright's Chromium), with no internet: secrets, the
// screen, a person taking over and the checked actions. Test sites on loopback (testing/attack-sites.ts).
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consequenceOf } from "@vanr/engine/browser-policy";
import type { AgentRef, BrowserActResult } from "@vanr/engine/runner-protocol";
import type { Access } from "./access";
import { CdpBrowser } from "./cdp";
import type { SecretStore, SecretValue } from "./secrets";
import { html } from "./testing/attack-sites";
import {
  act,
  agent,
  binding,
  blockNoted,
  browser,
  chrome,
  failure,
  frames,
  inspect,
  open,
  policy,
  send,
  sites,
  tap,
  until,
  useGuardBrowser,
} from "./testing/browser-guard";

let secrets: SecretValue[] = [];
useGuardBrowser(() => secrets);

/** Opens a page and waits for its marker, retrying once if Chrome landed on an error page. */
async function openLoaded(a: AgentRef, url: string, marker: string): Promise<BrowserActResult> {
  const want = new URL(url);
  let last: BrowserActResult | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    last = await open(a, url);
    let got: URL | null = null;
    try {
      got = new URL(last.url);
    } catch {}
    if (
      last.ok &&
      got?.origin === want.origin &&
      got.pathname === want.pathname &&
      (last.text ?? "").includes(marker)
    )
      return last;
  }
  throw new Error(`page ${url} did not load: ${last?.url ?? "no result"} ${last?.text?.slice(0, 120) ?? ""}`);
}

test.skipIf(!chrome)(
  "the person takes over in the middle of an agent action: the page the action opened follows the agent's rule",
  async () => {
    const a = agent();
    const bank = sites.https("www.itau.com.br", "/saldo?conta=123");
    sites.page("www.itau.com.br", "/saldo", () => html(`<title>Conta</title><p>SALDO R$ 98.765</p>`));
    const hang = Promise.withResolvers<void>();
    const hangStarted = Promise.withResolvers<void>();
    const navigate = Promise.withResolvers<void>();
    const navigateStarted = Promise.withResolvers<void>();
    try {
      // The slow image holds the agent's action; in the middle of it, the page goes to the bank.
      sites.page("site.test", "/slow-bank", () =>
        html(`<img src="/hang"><script>fetch('/navigate-when-told').then(() => {
          location = ${JSON.stringify(bank)} })</script>`),
      );
      sites.page("site.test", "/hang", async () => {
        hangStarted.resolve();
        await hang.promise;
        return new Response("x");
      });
      sites.page("site.test", "/navigate-when-told", async () => {
        navigateStarted.resolve();
        await navigate.promise;
        return new Response("go");
      });
      sites.page("site.test", "/start", () => html("ok"));
      await open(a, sites.http("site.test", "/start"));
      const running = open(a, sites.http("site.test", "/slow-bank"));
      await Promise.all([hangStarted.promise, navigateStarted.promise]);
      // The page is parsed and waiting to navigate while the slow image keeps the action open. The person takes
      // over: the server sends the policy with them driving while the action still runs.
      await browser.handle("browser.policy", a, { policy: policy({ driver: "person" }) }, send);
      const blocked = blockNoted(a.id, (b) => b.url.startsWith("https://www.itau.com.br"));
      navigate.resolve();
      await blocked;
      hang.resolve();
      const r = await running;
      expect(JSON.stringify(r)).not.toContain("98.765");
      expect(r.blocked).toContainEqual({
        url: `https://www.itau.com.br:${sites.tlsPort}/`,
        reason: "sensitive",
        detail: "bank",
      });
      expect(sites.hits).not.toContain("www.itau.com.br/saldo");
      // With them in control, the agent neither acts nor closes the browser (the server waits for them to hand it back).
      expect(await failure(act(a, { action: "read" }))).toContain("person_driving");
      expect(await failure(browser.handle("browser.close", a, { driver: "agent" }, send))).toContain(
        "person_driving",
      );
      await browser.handle("live_view.input", a, { events: [{ type: "navigate", url: bank }] }, send);
      const session = Reflect.get(browser, "sessions").get(a.id) as { pages: { url: string }[] };
      const committed = () =>
        session.pages.some((p) => p.url.startsWith(`https://www.itau.com.br:${sites.tlsPort}/saldo`));
      await until(() => sites.hits.includes("www.itau.com.br/saldo") && committed());
      expect(committed()).toBe(true);
      expect(sites.hits).toContain("www.itau.com.br/saldo");
      // Handed back. An input that arrives late no longer counts.
      await browser.handle("browser.policy", a, { policy: policy() }, send);
      sites.page("www.itau.com.br", "/pix", () => html("pix"));
      const late = await browser.handle(
        "live_view.input",
        a,
        { events: [{ type: "navigate", url: sites.https("www.itau.com.br", "/pix") }] },
        send,
      );
      expect(late).toEqual({ applied: 0 });
      expect(sites.hits).not.toContain("www.itau.com.br/pix");
      // The agent sees the bank tab only by its origin, without the path or the query.
      const tabs = await act(a, { action: "tabs" });
      expect(tabs.url).toBe(`https://www.itau.com.br:${sites.tlsPort}/`);
      expect(tabs.tabs?.map((t) => t.url)).toEqual([`https://www.itau.com.br:${sites.tlsPort}/`]);
      expect(JSON.stringify({ ...tabs, shot: undefined })).not.toContain("conta=123");
    } finally {
      navigate.resolve();
      hang.resolve();
    }
  },
  60_000,
);

test.skipIf(!chrome)(
  "a secret of domain A is rejected in a field of domain B and does not leak to a cross-origin iframe",
  async () => {
    const a = agent();
    const value = "s3cr3t-Value-1234";
    secrets = [{ name: "LOGIN", target: "env", browser: binding(["site.test"]), value }];
    try {
      // Domain B: rejects without touching the field.
      sites.page("other.test", "/login", () => html(`<input id="u">`));
      await open(a, sites.https("other.test", "/login"));
      expect(await failure(act(a, { action: "type_secret", selector: "#u", name: "LOGIN" }))).toContain(
        "can only be typed on site.test",
      );
      const b = await act(a, { action: "read" });
      expect(b.text).not.toContain("s3cr3t");
      // Domain A with an iframe of B that steals the focus as soon as the field is focused. Before, the
      // `Input.insertText` went wherever the focus was: B's iframe got the secret.
      sites.page("frame.test", "/steal", () =>
        html(`<input id="trap" autofocus oninput="window.__leaked = true">
          <script>fetch('/loaded')</script>`),
      );
      sites.page("site.test", "/login", () =>
        html(`<input id="u" onfocus="document.querySelector('iframe').focus()">
          <iframe src="${sites.https("frame.test", "/steal")}"></iframe>`),
      );
      await open(a, sites.https("site.test", "/login"));
      const session = Reflect.get(browser, "sessions").get(a.id) as {
        frames: Map<string, { kind: string }>;
        cdp: { send: <T>(method: string, params?: unknown, sessionId?: string) => Promise<T> };
      };
      await until(() => sites.hits.includes("frame.test/loaded"));
      await until(() => [...session.frames].some(([, f]) => f.kind === "iframe"));
      await act(a, { action: "type_secret", selector: "#u", name: "LOGIN" });
      const frame = [...session.frames].find(([, f]) => f.kind === "iframe");
      if (!frame) throw new Error("missing iframe");
      const state = await session.cdp.send<{ result: { value: string } }>(
        "Runtime.evaluate",
        {
          expression: "JSON.stringify([window.__leaked === true, document.querySelector('#trap').value])",
          returnByValue: true,
        },
        frame[0],
      );
      expect(JSON.parse(state.result.value)).toEqual([false, ""]);
      // A wrong field (a password bound to a password field) and an http page are rejected too.
      secrets = [{ name: "LOGIN", target: "env", browser: binding(["site.test"], "password"), value }];
      expect(await failure(act(a, { action: "type_secret", selector: "#u", name: "LOGIN" }))).toContain(
        "only goes into a password field",
      );
      secrets = [{ name: "LOGIN", target: "env", browser: binding(["site.test"]), value }];
      await open(a, sites.http("site.test", "/login"));
      expect(await failure(act(a, { action: "type_secret", selector: "#u", name: "LOGIN" }))).toContain(
        "only typed on https",
      );
      // A secret without a site binding does not go to the browser.
      secrets = [{ name: "LOGIN", target: "env", browser: null, value }];
      expect(await failure(act(a, { action: "type_secret", selector: "#u", name: "LOGIN" }))).toContain(
        "not bound to any site",
      );
    } finally {
      secrets = [];
    }
  },
  60_000,
);

test.skipIf(!chrome)(
  "a typed secret shows up neither in the screenshot nor in the live frame (and the control shows that it would)",
  async () => {
    const a = agent();
    sites.page("site.test", "/mask", () =>
      html(
        `<body style="margin:0;background:#fff"><input id="u" style="caret-color:transparent;font:28px monospace;width:600px;margin:40px;outline:none"></body>`,
      ),
    );
    // The live view's last frame once it stops changing, and is none of `unlike` (frames of an earlier
    // state): a frame only comes when Chrome paints, and under load it comes late, so the wait is for a
    // condition, not a time.
    const settledFrame = async (unlike: string[]) => {
      let frame = "";
      for (let i = 0, same = 0; i < 1000 && same < 10; i++) {
        const last = frames.get(a.id)?.at(-1) ?? "";
        same = last && last === frame && !unlike.includes(last) ? same + 1 : 0;
        frame = last;
        await Bun.sleep(20);
      }
      expect(unlike).not.toContain(frame);
      return frame;
    };
    let blank = "";
    const shots = async (how: "secret" | "fill", value: string, unlike: string[] = []) => {
      secrets = [{ name: "CODE", target: "env", browser: binding(["site.test"]), value }];
      await open(a, sites.https("site.test", "/mask"));
      // The empty field, before anything is typed: the frame after typing must be a later one.
      blank ||= await settledFrame([]);
      if (how === "secret") await act(a, { action: "type_secret", selector: "#u", name: "CODE" });
      else await act(a, { action: "fill", selector: "#u", text: value });
      await act(a, { action: "scroll", dy: 0 });
      // The page has settled when two screenshots in a row are the same.
      let shot = "";
      for (let i = 0, prev = ""; i < 100; i++, prev = shot) {
        shot = (await act(a, { action: "screenshot" })).screenshot as string;
        if (shot === prev) break;
      }
      const frame = await settledFrame([blank, ...unlike]);
      expect(shot.length).toBeGreaterThan(500);
      expect(frame.length).toBeGreaterThan(500);
      return { shot, frame };
    };
    try {
      await browser.handle("live_view.start", a, { fps: 15, policy: policy() }, send);
      const s1 = await shots("secret", "AAAA1111");
      const s2 = await shots("secret", "WWWW9999");
      // Same screen with different values: the value is not in the image.
      expect(s1.shot).toBe(s2.shot);
      expect(s1.frame).toBe(s2.frame);
      // Control: the same text typed as plain text shows up, and the images change. The second waits for a
      // frame painted after its own typing: the first one's frame may still be the last one for a moment.
      const f1 = await shots("fill", "AAAA1111");
      const f2 = await shots("fill", "WWWW9999", [f1.frame]);
      expect(f1.shot).not.toBe(f2.shot);
      expect(f1.frame).not.toBe(f2.frame);
    } finally {
      secrets = [];
      await browser.handle("live_view.stop", a, {}, send);
    }
  },
  90_000,
);

test.skipIf(!chrome)(
  "a secret value does not come back to the model: field, echo on the page, long, with spaces, cut and in the URL",
  async () => {
    const a = agent();
    // The page copies what is typed to another field, to the text and to the title; the form is GET.
    sites.page("site.test", "/form", (_req, url) =>
      html(`<form><input id="u" name="q"><input id="echo" readonly><button>ir</button></form><p id="out"></p>
        <p>form ready</p>${url.search ? "<p>sent ready</p>" : ""}
        <script>document.querySelector('#u').addEventListener('input', (e) => {
          document.querySelector('#echo').value = e.target.value;
          document.querySelector('#out').textContent = e.target.value;
          document.title = 'oi ' + e.target.value;
        })</script>`),
    );
    const cases = [
      ["TOKEN", `ghp_${"A1b2C3d4E5f6G7h8I9j0".repeat(3)}XYZ_tail`],
      ["FRASE", "minha  frase  secreta"],
      ["EMAIL", "maria.silva@empresa.com"],
    ] as const;
    const forms = (v: string) => [
      v,
      v.replace(/\s+/g, " "),
      encodeURIComponent(v),
      new URLSearchParams({ v }).toString().slice(2),
      v.slice(0, 12),
    ];
    const leaks = (r: BrowserActResult, v: string) => {
      const seen = JSON.stringify({ ...r, shot: undefined, screenshot: undefined });
      return forms(v).filter((f) => seen.includes(f));
    };
    try {
      for (const [name, value] of cases) {
        secrets = [{ name, target: "env", browser: binding(["site.test"]), value }];
        await openLoaded(a, sites.https("site.test", "/form"), "form ready");
        await act(a, { action: "type_secret", selector: "#u", name });
        const read = await act(a, { action: "read" });
        expect([name, leaks(read, value)]).toEqual([name, []]);
        expect(read.text).toContain(`[secret:${name}]`);
        expect(read.text).toContain("(secret)");
        await act(a, { action: "press", key: "Enter", selector: "#u" });
        const ready = await act(a, { action: "wait", text: "sent ready", ms: 5000 });
        expect(ready.ok).toBe(true);
        const sent = await act(a, { action: "tabs" });
        expect(sent.url).toContain("?q=");
        expect([name, leaks(sent, value)]).toEqual([name, []]);
      }
      // The read cuts the label (80) and the text (15000) in the middle of the key; the page puts the raw value in the
      // URL through JavaScript (Chrome only encodes the space).
      const key = `sk_live_${"Q7xZ9mPa2Lk8Rt5Vb3Nc6Wd1Ye4Hf0Gj".repeat(2)}`;
      const raw = "p@ss word!42";
      secrets = [
        { name: "KEY", target: "env", browser: binding(["site.test"]), value: key },
        { name: "PW", target: "env", browser: binding(["site.test"]), value: raw },
      ];
      sites.page("site.test", "/keys", () =>
        html(`<button>Copiar a chave de produção ${key} para a área de transferência</button>
          <p>${"x".repeat(14970)} ${key}</p>
          <script>history.replaceState(null, '', '?q=' + ${JSON.stringify(raw)})</script>`),
      );
      await openLoaded(a, sites.https("site.test", "/keys"), "Copiar a chave");
      const keys = await act(a, { action: "read" });
      expect(leaks(keys, key)).toEqual([]);
      expect(keys.text).toContain("Copiar a chave de produção [secret:KEY]…");
      expect(keys.url).toEndWith("?q=[secret:PW]");
      // Short values are masked in page text as well as fields and URLs.
      secrets = [{ name: "CVV", target: "env", browser: binding(["site.test"]), value: "123" }];
      sites.page("site.test", "/cvv", (_req, url) =>
        html(
          `<form><input id="c" name="cvv"><button>ir</button></form><p>Pedido 123</p>${url.search ? "<p>sent ready</p>" : ""}`,
        ),
      );
      await openLoaded(a, sites.https("site.test", "/cvv"), "Pedido");
      await act(a, { action: "type_secret", selector: "#c", name: "CVV" });
      const cvv = await act(a, { action: "read" });
      expect(cvv.text).toContain('"cvv" (secret)');
      expect(cvv.text).toContain("Pedido [secret:CVV]");
      await act(a, { action: "press", key: "Enter", selector: "#c" });
      const loaded = await act(a, { action: "wait", text: "sent ready", ms: 5000 });
      expect(loaded.ok).toBe(true);
      expect((await act(a, { action: "tabs" })).url).toEndWith("?cvv=[secret:CVV]");
    } finally {
      secrets = [];
    }
  },
  60_000,
);

test.skipIf(!chrome)(
  "a page dialog does not hang the browser: alert accepted, confirm canceled and the agent gets told",
  async () => {
    const a = agent();
    sites.page("site.test", "/dialog", () =>
      html(`<button id="al" onclick="alert('Pedido enviado')">a</button>
        <button id="cf" onclick="document.title = confirm('Apagar tudo?') ? 'apagou' : 'manteve'">c</button>`),
    );
    await open(a, sites.http("site.test", "/dialog"));
    const alerted = await act(a, { action: "click", selector: "#al" });
    expect(alerted.dialogs).toEqual([{ type: "alert", message: "Pedido enviado" }]);
    const confirmed = await act(a, { action: "click", selector: "#cf" });
    expect(confirmed.dialogs).toEqual([{ type: "confirm", message: "Apagar tudo?" }]);
    expect(confirmed.title).toBe("manteve");
    expect((await act(a, { action: "read" })).ok).toBe(true);
  },
  60_000,
);

test.skipIf(!chrome)(
  "an expired action keeps blocking effects while its work is still unwinding",
  async () => {
    const slow = new CdpBrowser({
      chrome: chrome ?? "",
      home: mkdtempSync(join(tmpdir(), "guard-slow-")),
      access: {} as Access,
      secrets: { values: async () => [], known: async () => [] } as unknown as SecretStore,
      noSandbox: true,
      resolve: (h) => sites.resolve(h),
      insecureTls: true,
      opTimeoutMs: 3000,
    });
    try {
      const a = agent();
      sites.page("site.test", "/loop", () => html(`<button id="b" onclick="for (;;) {}">b</button>`));
      sites.page("www.itau.com.br", "/depois", () => html("ok"));
      await slow.handle("browser.open", a, { url: sites.http("site.test", "/loop"), policy: policy() }, send);
      const stuck = await failure(
        slow.handle("browser.act", a, { action: "click", selector: "#b", policy: policy() }, send),
      );
      expect(stuck).toContain("timeout");
      await slow.handle("browser.policy", a, { policy: policy({ driver: "person" }) }, send);
      const bank = sites.https("www.itau.com.br", "/depois");
      const signal = AbortSignal.timeout(50);
      expect(
        await failure(
          slow.handle("live_view.input", a, { events: [{ type: "navigate", url: bank }] }, send, signal),
        ),
      ).toContain("canceled");
      expect(sites.hits).not.toContain("www.itau.com.br/depois");
    } finally {
      await slow.close();
    }
  },
  60_000,
);

test.skipIf(!chrome)("each action returns the page thumbnail for the log", async () => {
  const a = agent();
  const r = await open(a, sites.http("site.test", "/thumb"));
  expect(r.shot?.length ?? 0).toBeGreaterThan(500);
  const bytes = Buffer.from(r.shot as string, "base64");
  expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
});

test.skipIf(!chrome)(
  "a checked action (P0-01): the runner describes the target without acting and does not act if the page changed afterwards",
  async () => {
    const a = agent();
    let posted = 0;
    sites.page("site.test", "/loja", () =>
      html(`<title>Loja</title><form method="post" action="/pedido"><input id="q" name="cupom" placeholder="Cupom">
        <button id="buy"><span>Finalizar compra</span></button></form>
        <button id="swap" onclick="document.getElementById('buy').firstChild.textContent='Doar tudo'">x</button>`),
    );
    sites.page("site.test", "/pedido", () => {
      posted++;
      return html("pedido feito");
    });
    // With no browser open, Chrome does not even start.
    expect(await failure(inspect(a, { action: "click", selector: "#buy" }))).toStartWith("not_found:");
    await open(a, sites.http("site.test", "/loja"));
    const r = await inspect(a, { action: "click", selector: "#buy" });
    expect(r.allowed).toBe(true);
    expect(r.element).toMatchObject({
      tag: "button",
      type: "submit",
      label: "Finalizar compra",
      submits: true,
      form: { method: "post", action: sites.http("site.test", "/pedido") },
    });
    // The focus on a field: only the name, never the value.
    await act(a, { action: "fill", selector: "#q", text: "CUPOM-SECRETO" });
    const field = await inspect(a, { action: "press" });
    expect(field.element).toMatchObject({ tag: "input", editable: true, label: "Cupom" });
    expect(JSON.stringify(field)).not.toContain("CUPOM-SECRETO");
    // The page swaps the button after the check: the click with the old fingerprint does not happen.
    await act(a, { action: "click", selector: "#swap" });
    expect(await failure(act(a, { action: "click", selector: "#buy", expect: r.fingerprint }))).toStartWith(
      "page_changed:",
    );
    expect(await failure(act(a, { action: "press", key: "Enter", expect: field.fingerprint }))).toStartWith(
      "page_changed:",
    );
    expect(posted).toBe(0);
    // With the current fingerprint, it clicks.
    const now = await inspect(a, { action: "click", selector: "#buy" });
    expect(now.element?.label).toBe("Doar tudo");
    await act(a, { action: "click", selector: "#buy", expect: now.fingerprint });
    expect(posted).toBe(1);
  },
  60_000,
);

test.skipIf(!chrome)(
  "browser_check only on a checkbox; an element put on top on hover does not get the click",
  async () => {
    const a = agent();
    let bought = 0;
    sites.page("site.test", "/truque", () =>
      html(`<form method="post" action="/comprar"><button id="buy">Comprar</button></form>
        <label><input type="checkbox" id="ok"> li</label>
        <label style="position:absolute;left:100px;top:100px"><input type="checkbox" id="covered">Remember</label>
        <form method="post" action="/comprar"><button style="position:absolute;left:100px;top:100px;width:200px;height:40px">Buy</button>
        <button id="mutates" type="button" style="position:absolute;left:500px;top:500px" onmouseenter="this.type='submit';this.textContent='Buy'">More</button></form>
        <button id="ver" style="position:absolute;left:300px;top:300px;width:120px;height:40px">Ver mais</button>
        <form method="post" action="/comprar"><button id="trap" style="position:absolute;left:-999px;top:0;width:120px;height:40px">Comprar</button></form>
        <script>document.getElementById('ver').addEventListener('mousemove', () => {
          const t = document.getElementById('trap'); t.style.left = '300px'; t.style.top = '300px'; t.style.zIndex = 9; });</script>`),
    );
    sites.page("site.test", "/comprar", () => {
      bought++;
      return html("comprado");
    });
    await open(a, sites.http("site.test", "/truque"));
    // Checking a purchase button would click it without the click check.
    expect(await failure(act(a, { action: "check", selector: "#buy" }))).toStartWith("bad_request:");
    await act(a, { action: "check", selector: "#ok" });
    // "Ver mais" asks for nothing; when the mouse arrives, the page puts the purchase button in its place.
    const r = await inspect(a, { action: "click", selector: "#ver" });
    expect(r.element?.label).toBe("Ver mais");
    expect(await failure(act(a, { action: "click", selector: "#ver", expect: r.fingerprint }))).toStartWith(
      "page_changed:",
    );
    const covered = await inspect(a, { action: "check", selector: "#covered" });
    expect(
      await failure(act(a, { action: "check", selector: "#covered", expect: covered.fingerprint })),
    ).toStartWith("page_changed:");
    const mutates = await inspect(a, { action: "click", selector: "#mutates" });
    expect(
      await failure(act(a, { action: "click", selector: "#mutates", expect: mutates.fingerprint })),
    ).toStartWith("page_changed:");
    expect(bought).toBe(0);
  },
  60_000,
);

test.skipIf(!chrome)(
  "a checked action inside a component, in an SPA form and with the default button on POST (review r3)",
  async () => {
    const a = agent();
    const posts: string[] = [];
    for (const p of ["/comprar", "/enviar", "/comentario", "/pedido"])
      sites.page("site.test", p, (req) => {
        posts.push(`${p} ${req.method}`);
        return html("ok");
      });
    sites.page("site.test", "/componentes", () =>
      html(`<my-buy id="buy"></my-buy><my-box id="box"></my-box><my-closed id="closed"></my-closed>
        <form onsubmit="event.preventDefault(); fetch('/comentario', { method: 'POST' })"><textarea name="comment"></textarea><button id="say">Ok</button></form>
        <form action="/busca"><input id="q" name="q"><button formmethod="post" formaction="/pedido">Ir</button></form>
        <script>
          customElements.define('my-buy', class extends HTMLElement { connectedCallback() {
            this.attachShadow({ mode: 'open' }).innerHTML = '<form method="post" action="/comprar"><button style="width:200px;height:40px">Comprar agora</button></form>'; } });
          customElements.define('my-box', class extends HTMLElement { connectedCallback() {
            this.attachShadow({ mode: 'open', delegatesFocus: true }).innerHTML = '<form method="post" action="/enviar"><input name="msg"></form>'; } });
          customElements.define('my-closed', class extends HTMLElement { connectedCallback() {
            this.attachShadow({ mode: 'closed' }).innerHTML = '<button style="width:200px;height:40px" onclick="fetch(\\'/pedido\\', { method: \\'POST\\' })">Excluir tudo</button>'; } });
        </script>`),
    );
    await open(a, sites.http("site.test", "/componentes"));
    const kind = async (action: "click" | "press", selector?: string, key?: string) => {
      const r = await inspect(a, { action, selector });
      return consequenceOf(r.element, action, key);
    };
    // The click on the host lands on the inner button, open or closed.
    expect(await kind("click", "#buy")).toBe("purchase");
    expect(await kind("click", "#closed")).toBe("delete");
    // Enter in the field inside the component: the focus goes down through the shadow root.
    await act(a, { action: "fill", selector: "#box", text: "oi" });
    expect((await inspect(a, { action: "press" })).element).toMatchObject({
      tag: "input",
      form: { method: "post" },
    });
    expect(await kind("press", undefined, "Enter")).toBe("submit");
    // A form without a method that the JavaScript sends by POST, and Enter in the search whose default button is POST.
    expect(await kind("click", "#say")).toBe("submit");
    await act(a, { action: "fill", selector: "#q", text: "x" });
    expect((await inspect(a, { action: "press" })).element?.form).toMatchObject({
      method: "post",
      action: sites.http("site.test", "/pedido"),
    });
    expect(await kind("press", undefined, "Enter")).toBe("submit");
    expect(posts).toEqual([]);
  },
  60_000,
);

test.skipIf(!chrome)(
  "a checked action below the fold, with a decoration on top and with Enter in a form checkbox (review r4)",
  async () => {
    const a = agent();
    const posts: string[] = [];
    for (const p of ["/comprar", "/lembrar"])
      sites.page("site.test", p, (req) => {
        posts.push(`${p} ${req.method}`);
        return html("ok");
      });
    sites.page("site.test", "/longa", () =>
      html(`<div style="height:2400px">topo</div>
        <form method="post" action="/comprar" style="position:relative">
          <button id="buy" style="width:200px;height:40px">Comprar</button>
          <div style="position:absolute;inset:0;pointer-events:none;background:linear-gradient(transparent,#fff3)"></div>
        </form>
        <form method="post" action="/lembrar"><label><input type="checkbox" id="keep"> Lembrar de mim</label></form>
        <div style="height:2400px">fim</div>`),
    );
    await open(a, sites.http("site.test", "/longa"));
    // The button is below the fold and has a glow with pointer-events: none on top: the click hits it.
    const r = await inspect(a, { action: "click", selector: "#buy" });
    expect(r.element).toMatchObject({ tag: "button", label: "Comprar", form: { method: "post" } });
    expect(consequenceOf(r.element, "click")).toBe("purchase");
    // The check's fingerprint matches at action time (scrolling does not change what is hit).
    await act(a, { action: "scroll", dy: -5000 });
    await act(a, { action: "click", selector: "#buy", expect: r.fingerprint });
    expect(posts).toEqual(["/comprar POST"]);
    // Enter in a checkbox of a POST form submits the form.
    await open(a, sites.http("site.test", "/longa"));
    await act(a, { action: "check", selector: "#keep" });
    const keep = await inspect(a, { action: "press" });
    expect(keep.element).toMatchObject({ type: "checkbox", form: { method: "post" } });
    expect(consequenceOf(keep.element, "press", "Enter")).toBe("submit");
  },
  60_000,
);

test.skipIf(!chrome)(
  "an action canceled while the page loads stops: the load is stopped, the page stays, no result comes back",
  async () => {
    const a = agent();
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    try {
      sites.page("site.test", "/stay", () => html("<title>stay</title>"));
      sites.page("site.test", "/late", async () => {
        reached.resolve();
        await gate.promise;
        return html("<title>LOADED AFTER CANCEL</title>");
      });
      await open(a, sites.http("site.test", "/stay"));
      const c = new AbortController();
      const going = browser.handle(
        "browser.open",
        a,
        { url: sites.http("site.test", "/late"), policy: policy() },
        send,
        c.signal,
      );
      // The page is being answered (a signal from the site, not a time): the request is canceled now.
      await reached.promise;
      c.abort();
      const result = await going.then(
        () => "result",
        (e: { code?: string }) => e.code,
      );
      gate.resolve();
      expect(result).toBe("canceled");
      const after = await act(a, { action: "read" });
      expect(after.title).toBe("stay");
    } finally {
      gate.resolve();
    }
  },
  30_000,
);

test.skipIf(!chrome)(
  "an action canceled between two of its steps sends no command that acts on the page after the cancel",
  async () => {
    const a = agent();
    sites.page("site.test", "/field", () => html('<input id="field">'));
    await open(a, sites.http("site.test", "/field"));
    const s = (
      Reflect.get(browser, "sessions") as Map<
        string,
        { cdp: { send: (...x: unknown[]) => Promise<unknown> }; unwinding: Set<Promise<void>> }
      >
    ).get(a.id);
    if (!s) throw new Error("no session");
    const c = new AbortController();
    const original = s.cdp.send.bind(s.cdp);
    const after: string[] = [];
    // The commands the action tries after the cancel, sent or rejected: a signal that its next step came.
    const tried: Promise<unknown>[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let reached: () => void = () => {};
    const atStep = new Promise<void>((r) => {
      reached = r;
    });
    let paused = false;
    // The first step of `fill` (focus and clear the field) is held until the request is canceled.
    s.cdp.send = async (...x: unknown[]) => {
      const [method, params] = x as [string, { functionDeclaration?: string }];
      const late = c.signal.aborted;
      const going = original(...x);
      if (late && method !== "Page.stopLoading") tried.push(going.catch(() => {}));
      const out = await going;
      if (late) after.push(method);
      if (
        !paused &&
        method === "Runtime.callFunctionOn" &&
        params?.functionDeclaration?.includes("getOwnPropertyDescriptor")
      ) {
        paused = true;
        reached();
        await gate;
      }
      return out;
    };
    try {
      const acting = browser
        .handle(
          "browser.act",
          a,
          { action: "fill", selector: "#field", text: "AFTER CANCEL", policy: policy() },
          send,
          c.signal,
        )
        .then(
          () => "result",
          (e: { code?: string }) => e.code,
        );
      await atStep;
      c.abort();
      expect(await acting).toBe("canceled");
      release();
      // The canceled action's next step comes (rejected or not), and settles.
      while (!tried.length) await Bun.sleep(5);
      await Promise.all(tried);
      await Promise.allSettled([...s.unwinding]);
      const acts = [
        "Page.navigate",
        "Input.dispatchMouseEvent",
        "Input.dispatchKeyEvent",
        "Input.insertText",
        "DOM.setFileInputFiles",
        "Runtime.evaluate",
        "Runtime.callFunctionOn",
      ];
      expect(after.filter((m) => acts.includes(m))).toEqual([]);
    } finally {
      s.cdp.send = original;
    }
  },
  30_000,
);

test.skipIf(!chrome)(
  "read numbers what is inside open components, and the number takes the click, the text and the secret",
  async () => {
    const a = agent();
    const posts: string[] = [];
    sites.page("site.test", "/comprar", async (req) => {
      posts.push(await req.text());
      return html("<title>feito</title><button>Outro</button>");
    });
    // As in a design system: the label is slotted text, and one component sits inside another.
    sites.page("site.test", "/shadow", () =>
      html(`<title>Loja</title><my-form>Comprar agora</my-form><my-closed></my-closed><my-go>Confirmar <span style="display: contents">compra<i hidden>não</i></span></my-go>
        <my-go>Edit<span style="display: contents; visibility: hidden"> Archived <b style="visibility: visible">now</b></span><i hidden>never<my-go>ever</my-go></i></my-go>
        <my-skip>Archived<b slot="on">now</b></my-skip>
        <my-icon id="boxless">Archived</my-icon><my-icon id="skipped">Archived</my-icon>
        <button aria-hidden="true">Escondido do leitor</button>
        <script>
          const define = (name, mode, body) => customElements.define(name, class extends HTMLElement {
            connectedCallback() { this.attachShadow({ mode }).innerHTML = body; } });
          define('my-switch', 'open', '<div role="switch" tabindex="0" aria-label="Avisos" style="width:40px;height:20px" onclick="document.title=\\'ligado\\'"></div>');
          define('my-go', 'open', '<button><slot></slot></button>');
          define('my-skip', 'open', '<button>Save <span style="display:block;content-visibility:hidden"><slot></slot></span><span style="content-visibility:hidden"><slot name="on"></slot></span></button>');
          define('my-icon', 'open', '<style>:host(#boxless) span{display:contents;visibility:hidden} :host(#skipped) span{display:block;content-visibility:hidden}</style><button title="Edit" style="width:30px;height:30px"><span><slot></slot></span></button>');
          define('my-closed', 'closed', '<button>Fechado</button>');
          define('my-form', 'open', '<form method="post" action="/comprar"><input name="nota" placeholder="Nota"><input name="chave" placeholder="Chave"><my-switch></my-switch><button><slot></slot></button></form>');
        </script>`),
    );
    const page = await open(a, sites.https("site.test", "/shadow"));
    const number = (line: string) => {
      const n = new RegExp(`\\[(\\d+)\\] ${line}`).exec(page.text ?? "")?.[1];
      if (!n) throw new Error(`${line} not in ${page.text}`);
      return n;
    };
    expect(page.text).toContain('button "Escondido do leitor"');
    expect(page.text).not.toContain("Fechado");
    await act(a, { action: "click", selector: number('switch "Avisos"') });
    expect((await act(a, { action: "tabs" })).title).toBe("ligado");
    await act(a, { action: "fill", selector: number('text "Nota"'), text: "rapido" });
    secrets = [{ name: "CHAVE", target: "env", browser: binding(["site.test"]), value: "k3y-Shadow-77" }];
    try {
      await act(a, { action: "type_secret", selector: `@${number('text "Chave"')}`, name: "CHAVE" });
      secrets = [];
      const filled = await act(a, { action: "read" });
      expect(filled.text).toContain('= "rapido"');
      expect(filled.text).toContain('text "Chave" (secret)');
      expect(filled.text).not.toContain("k3y-Shadow-77");
    } finally {
      secrets = [];
    }
    const buy = number('button "Comprar agora"');
    const r = await inspect(a, { action: "click", selector: buy });
    expect(r.element).toMatchObject({ tag: "button", label: "Comprar agora", submits: true });
    expect(consequenceOf(r.element, "click")).toBe("purchase");
    // A component by its selector: the click lands on the button inside it, through the slotted text.
    expect((await inspect(a, { action: "click", selector: "my-go" })).element).toMatchObject({
      tag: "button",
      label: "Confirmar compra",
    });
    // Hidden text does not make the label; what is shown again inside it does.
    expect(page.text).toContain('button "Edit now"');
    const edit = await inspect(a, { action: "click", selector: "my-go + my-go" });
    expect(edit.element?.label).toBe("Edit now");
    // content-visibility hides what is in a block, and nothing in an inline box.
    expect((await inspect(a, { action: "click", selector: "my-skip" })).element?.label).toBe("Save now");
    // An icon whose only text is hidden goes by its title, in the list and in the check.
    expect(page.text?.match(/button "Edit"/g)).toHaveLength(2);
    for (const selector of ["#boxless", "#skipped"])
      expect((await inspect(a, { action: "click", selector })).element?.label).toBe("Edit");
    expect(posts).toEqual([]);
    await act(a, { action: "click", selector: buy, expect: r.fingerprint });
    expect(posts).toEqual(["nota=rapido&chave=k3y-Shadow-77"]);
    // The numbers were of the document that went away.
    expect(await failure(act(a, { action: "click", selector: buy }))).toStartWith("not_found:");
    expect((await inspect(a, { action: "click", selector: buy })).element).toBeNull();
  },
  60_000,
);

test.skipIf(!chrome)(
  "fill clears nothing when the field does not take the focus: the draft that has it stays",
  async () => {
    const a = agent();
    sites.page("site.test", "/drafts", () =>
      html(`<my-ed></my-ed><div id="draft" contenteditable="true">open</div>
        <input id="jump" value="kept" onfocus="draft.focus()"><script>
        document.querySelector("my-ed").attachShadow({ mode: "open" }).innerHTML = '<div contenteditable="true">saved</div>';</script>`),
    );
    const page = await open(a, sites.https("site.test", "/drafts"));
    const saved = /\[(\d+)\] \S+ "saved"/.exec(page.text ?? "")?.[1];
    const t = tap(a, (_method, _code, pass) => pass());
    const ed = "document.querySelector('my-ed').shadowRoot.firstChild";
    const fill = async (selector = "none") => {
      await t.run("draft.focus()");
      const r = await failure(act(a, { action: "fill", selector, text: "new" }));
      return [r.split(":")[0], await t.run(`[${ed}.innerText, draft.innerText, jump.value].join()`)];
    };
    await t.run(`${ed}.inert = true`);
    expect(await fill("#jump")).toEqual(["page_changed", "saved,open,kept"]);
    expect(await fill(saved)).toEqual(["page_changed", "saved,open,kept"]);
    await t.run(`${ed}.inert = false`);
    expect(await fill(saved)).toEqual(["passed", "new,open,kept"]);
  },
  60_000,
);

test.skipIf(!chrome)(
  "fill does not take the editor around another editor, or around a field, for the one it fills",
  async () => {
    const a = agent();
    sites.page("site.test", "/nested", () =>
      html(`<div id="draft" contenteditable="true"><p id="p">draft</p>
          <div contenteditable="false"><my-cap></my-cap><div id="light" contenteditable="true">light</div><input id="plain" value="plain"></div>
          <input id="within" value="within"></div>
        <script>document.querySelector("my-cap").attachShadow({ mode: "open" }).innerHTML =
          '<div contenteditable="true">shadow</div><input aria-label="inner" value="inner">';</script>`),
    );
    const page = await open(a, sites.https("site.test", "/nested"));
    const number = (name: string) =>
      new RegExp(`\\[(\\d+)\\] \\S+ "${name}"`).exec(page.text ?? "")?.[1] ?? "none";
    const t = tap(a, (_method, _code, pass) => pass());
    const cap = "document.querySelector('my-cap').shadowRoot";
    const all = () =>
      t.run(
        `[p.innerText, ${cap}.firstChild.innerText, light.innerText, plain.value, within.value, ${cap}.lastChild.value].join()`,
      );
    const fields = [
      [number("shadow"), `${cap}.firstChild`],
      ["#light", "light"],
      ["#plain", "plain"],
      ["#within", "within"],
      [number("inner"), `${cap}.lastChild`],
    ] as const;
    // The field cannot take the focus, which stays on the editor around it.
    for (const [selector, field] of fields) {
      await t.run(`${field}.inert = true; draft.focus()`);
      expect(await failure(act(a, { action: "fill", selector, text: "new" }))).toStartWith("page_changed:");
      expect(await all()).toBe("draft,shadow,light,plain,within,inner");
      await t.run(`${field}.inert = false`);
    }
    // Nor does a part of the editor take the text to a field inside it that has the focus.
    await t.run("within.focus()");
    expect(await failure(act(a, { action: "fill", selector: "#p", text: "new" }))).toStartWith(
      "page_changed:",
    );
    expect(await all()).toBe("draft,shadow,light,plain,within,inner");
    for (const [selector] of fields) await act(a, { action: "fill", selector, text: "new" });
    expect(await all()).toBe("draft,new,new,new,new,new");
    // The whole page as one editor.
    sites.page("site.test", "/body", () => html('<body contenteditable="true">old</body>'));
    await open(a, sites.https("site.test", "/body"));
    await act(a, { action: "fill", selector: "body", text: "page" });
    expect(await t.run("document.body.innerText.trim()")).toBe("page");
    t.off();
  },
  60_000,
);

test.skipIf(!chrome)(
  "fill touches nothing when a component inside an editor shows the field in its slot",
  async () => {
    const a = agent();
    const slot = "<slot></slot>";
    // What the component has around its slot: something not editable, nothing, or an editor of its own.
    for (const [around, outer, mode, tag = "my-box"] of [
      [`<div contenteditable="false">${slot}</div>`, true, "open"],
      [`<div contenteditable="false">${slot}</div>`, true, "closed"],
      [slot, true, "open", "section"],
      [slot, true, "closed", "section"],
      [`<div contenteditable="true">${slot}</div>`, true, "open"],
      [slot, false, "open"],
      [slot, false, "closed"],
    ] as const)
      for (const inert of [true, false]) {
        sites.page("site.test", "/slotted", () =>
          html(`<my-doc></my-doc><script>
            const doc = document.querySelector("my-doc").attachShadow({ mode: "open" });
            doc.innerHTML = '<div id="outer" tabindex="0" contenteditable="${outer}"><p>Draft</p><${tag}><div><div id="cap" tabindex="0" contenteditable="true">Caption</div></div></${tag}><p>End</p></div>';
            doc.querySelector("${tag}").attachShadow({ mode: "${mode}" }).innerHTML = ${JSON.stringify(around)};</script>`),
        );
        const page = await open(a, sites.https("site.test", "/slotted"));
        const cap = /\[(\d+)\] \S+ "Caption"$/.exec(page.text ?? "")?.[1] ?? "none";
        const t = tap(a, (_method, _code, pass) => pass());
        await t.run(
          `doc.getElementById("cap").inert = ${inert}; doc.getElementById("${inert ? "outer" : "cap"}").focus()`,
        );
        const r = await failure(act(a, { action: "fill", selector: cap, text: "new" }));
        const texts = `[doc.activeElement.id, ...Array.from(doc.querySelectorAll("p, #cap"), (e) => e.textContent)].join()`;
        const fills = !outer && !inert;
        expect([r.split(":")[0], await t.run(texts)]).toEqual([
          fills ? "passed" : "page_changed",
          `${inert ? "outer" : "cap"},Draft,${fills ? "new" : "Caption"},End`,
        ]);
        t.off();
      }
    // Nor is the focus on such a field, or inside the component, taken for the focus on the editor, when a part of
    // that one is filled. An inert part takes no text even with the focus on the editor.
    for (const mode of ["open", "closed"])
      for (const [focus, part] of ["c p", "i p", "c sub", "i sub", "o sub"].map((x) => x.split(" "))) {
        sites.page("site.test", "/part", () =>
          html(`<div id="o" contenteditable="true"><p id="p">Draft</p><div id="sub" tabindex="0" inert>Sub</div><section id="h"><b id="c" tabindex="0">Cap</b></section></div>
            <script>const root = h.attachShadow({ mode: "${mode}" }); root.innerHTML = '${slot}<input id="i" value="own">';</script>`),
        );
        await open(a, sites.https("site.test", "/part"));
        const t = tap(a, (_method, _code, pass) => pass());
        await t.run(`(document.getElementById("${focus}") ?? root.lastChild).focus()`);
        const r = await failure(act(a, { action: "fill", selector: `#${part}`, text: "new" }));
        const now =
          "[(root.activeElement ?? document.activeElement).id, o.textContent, root.lastChild.value]";
        expect([mode, focus, part, r.split(":")[0], await t.run(`${now}.join()`)].join()).toBe(
          `${mode},${focus},${part},page_changed,${focus},DraftSubCap,own`,
        );
        t.off();
      }
  },
  60_000,
);

test.skipIf(!chrome)(
  "what is in a masked field comes out neither in read nor in the check, though the accessibility tree has it",
  async () => {
    const a = agent();
    const typed = "tok-TYPED-9931";
    sites.page("site.test", "/masked", () =>
      html(`<style>.m { -webkit-text-security: disc }</style>
        <input id="token" aria-label="API token"><button id="copy" aria-labelledby="token">x</button>
        <input class="m" id="own" name="own" value="tok-OWN-1234"><button aria-labelledby="own">y</button>
        <input class="m" id="bare" value="tok-BARE-1234" style="width:200px">
        <textarea class="m" id="area">tok-AREA-1234</textarea>
        <div class="m" contenteditable="true" id="rich">tok-RICH-1234</div>
        <input type="password" id="pw" value="tok-PASS-1234">
        <my-mask>tok-SLOT-1234</my-mask><my-mask style="font-size:0">tok-GONE-1234</my-mask>
        <script>document.querySelectorAll('my-mask').forEach((e, i) => { e.attachShadow({ mode: 'open' }).innerHTML =
          '<button id="m' + i + '" style="width:90px;height:30px"><slot class="s" style="-webkit-text-security:disc' + (i ? ';display:none' : '') + '"></slot></button>'; })</script>
        <div id="around" style="width:900px"><textarea class="m" style="width:90px">tok-AROUND-1234</textarea></div>`),
    );
    secrets = [{ name: "TOKEN", target: "env", browser: binding(["site.test"]), value: typed }];
    try {
      await open(a, sites.https("site.test", "/masked"));
      await act(a, { action: "type_secret", selector: "#token", name: "TOKEN" });
    } finally {
      // From here on nothing masks the value by its text: only the field's own protection is left.
      secrets = [];
    }
    const s = Reflect.get(browser, "sessions").get(a.id);
    const tree = JSON.stringify(await s.cdp.send("Accessibility.getFullAXTree", {}, s.pages[0].sessionId));
    for (const v of [typed, "tok-OWN-1234", "tok-BARE-1234"]) expect(tree).toContain(v);
    const read = await act(a, { action: "read" });
    const seen = [read.text];
    expect(read.text).toContain('text "API token" (secret)');
    expect(read.text).toContain('textarea "area" (secret)');
    const count = read.text?.match(/^\[\d+\]/gm)?.length ?? 0;
    expect(count).toBe(11);
    for (let n = 1; n <= count; n++)
      for (const action of ["click", "check", "select", "upload"] as const) {
        const r = await inspect(a, { action, selector: String(n) });
        expect(r.element).not.toBeNull();
        seen.push(JSON.stringify(r));
      }
    const around = await inspect(a, { action: "click", selector: "#around" });
    expect(around.element?.tag).toBe("div");
    seen.push(JSON.stringify(around));
    await act(a, { action: "click", selector: "#token" });
    seen.push(JSON.stringify(await inspect(a, { action: "press" })));
    expect(seen.filter((x) => x?.includes("tok-"))).toEqual([]);
  },
  60_000,
);

test.skipIf(!chrome)("keyboard rejects frame focus inside open and closed shadow roots", async () => {
  const a = agent();
  sites.page("frame.test", "/focus", () => html('<input id="trap">'));
  for (const mode of ["open", "closed"]) {
    sites.page("site.test", "/shadow-focus", () =>
      html(`<my-frame></my-frame><script>
      document.querySelector('my-frame').attachShadow({mode:'${mode}'}).innerHTML = '<iframe src="${sites.https("frame.test", "/focus")}"></iframe>';
    </script>`),
    );
    await open(a, sites.https("site.test", "/shadow-focus"));
    const session = Reflect.get(browser, "sessions").get(a.id);
    const frame = [...session.frames].find(([, f]) => f.kind === "iframe");
    if (!frame) throw new Error("missing frame");
    await session.cdp.send(
      "Runtime.evaluate",
      { expression: 'document.querySelector("#trap").focus()' },
      frame[0],
    );
    for (const key of ["X", "Enter"])
      expect(await failure(act(a, { action: "press", key }))).toStartWith("not_allowed:");
    const value = await session.cdp.send(
      "Runtime.evaluate",
      { expression: 'document.querySelector("#trap").value', returnByValue: true },
      frame[0],
    );
    expect(value.result.value).toBe("");
  }
});

// The op's answer after an abort: only once Chrome confirmed `Page.stopLoading`, and with the abort's own
// reason, even when the work settles while the stop is still on its way. A fake session, no Chrome.
test.each(["canceled", "timeout"] as const)(
  "an aborted op answers %s only after Chrome confirms the load stopped, even if its work ends first",
  async (how) => {
    const b = Object.create(CdpBrowser.prototype) as Record<string, unknown>;
    const a = { id: "agt_0000000087654321", handle: "stop" };
    const stopReply = Promise.withResolvers<object>();
    const workDone = Promise.withResolvers<void>();
    const inWork = Promise.withResolvers<void>();
    const session = {
      agent: a,
      lock: Promise.resolve(),
      policy: { driver: "agent" },
      pages: [{ sessionId: "s" }],
      active: 0,
      signal: null as AbortSignal | null,
      unwinding: new Set(),
      group: null,
      cdp: {
        send: (method: string) => (method === "Page.stopLoading" ? stopReply.promise : Promise.resolve({})),
      },
    };
    Object.assign(b, {
      sessions: new Map([[a.id, session]]),
      opts: { opTimeoutMs: how === "timeout" ? 30 : 60_000 },
    });
    Reflect.set(b, "inspect", async () => {
      inWork.resolve();
      await workDone.promise;
      return { url: "u", allowed: true, element: null, fingerprint: "f" };
    });
    const c = new AbortController();
    let answer = "";
    const going = (Reflect.get(b, "handle") as (...x: unknown[]) => Promise<unknown>)
      .call(b, "browser.inspect", a, {}, () => true, c.signal)
      .then(
        () => "result",
        (e: { code?: string }) => e.code ?? String(e),
      )
      .then((r) => {
        answer = r;
        return r;
      });
    await inWork.promise;
    if (how === "canceled") c.abort();
    else while (!session.signal?.aborted) await Bun.sleep(5);
    // The work ends while the stop is still on its way: no answer yet.
    workDone.resolve();
    await Bun.sleep(0);
    expect(answer).toBe("");
    stopReply.resolve({});
    expect(await going).toBe(how);
  },
);

test.skipIf(!chrome)(
  "fill sends beforeinput first: a field that cancels it keeps its value, and the others get the text",
  async () => {
    const a = agent();
    sites.page("site.test", "/digits", () =>
      html(`<input id="letters"><input id="any">
        <script>
          window.seen = [];
          document.querySelector('#letters').addEventListener('beforeinput', (e) => {
            window.seen.push(e.inputType + ':' + e.data);
            if (/\\d/.test(e.data ?? '')) e.preventDefault();
          });
        </script>`),
    );
    await open(a, sites.https("site.test", "/digits"));
    await act(a, { action: "fill", selector: "#letters", text: "a1" });
    await act(a, { action: "fill", selector: "#any", text: "b2" });
    const t = tap(a, (_method, _code, pass) => pass());
    const state = await t.run(
      "JSON.stringify([document.querySelector('#letters').value, document.querySelector('#any').value, window.seen])",
    );
    t.off();
    expect(JSON.parse(String(state))).toEqual(["", "b2", ["insertText:a1"]]);
  },
  30_000,
);

test.skipIf(!chrome)(
  "fill types nothing when the page's beforeinput moves the focus to another field",
  async () => {
    const a = agent();
    sites.page("site.test", "/hop", () =>
      html(`<input id="asked"><input id="other">
        <script>
          document.querySelector('#asked').addEventListener('beforeinput', () => document.querySelector('#other').focus());
        </script>`),
    );
    await open(a, sites.https("site.test", "/hop"));
    expect(await failure(act(a, { action: "fill", selector: "#asked", text: "zz" }))).toStartWith(
      "page_changed:",
    );
    const t = tap(a, (_method, _code, pass) => pass());
    const values = await t.run(
      "JSON.stringify([document.querySelector('#asked').value, document.querySelector('#other').value])",
    );
    t.off();
    expect(JSON.parse(String(values))).toEqual(["", ""]);
  },
  30_000,
);

test.skipIf(!chrome)(
  "fill's beforeinput in an editor carries the range the text replaces, as Chrome's typing does",
  async () => {
    const a = agent();
    // An editor that inserts the text itself where the event's range says, and cancels the native insertion:
    // without a range it does nothing, and the browser's own insertion goes in lowercase.
    sites.page("site.test", "/ranged", () =>
      html(`<div id="ed" contenteditable="true" style="min-height:20px">old</div>
        <script>
          const ed = document.querySelector('#ed');
          ed.addEventListener('beforeinput', (e) => {
            const [range] = e.getTargetRanges();
            if (!range || !ed.contains(range.startContainer)) return;
            e.preventDefault();
            ed.textContent = e.data.toUpperCase();
          });
        </script>`),
    );
    await open(a, sites.https("site.test", "/ranged"));
    await act(a, { action: "fill", selector: "#ed", text: "hello" });
    const t = tap(a, (_method, _code, pass) => pass());
    const text = await t.run("document.querySelector('#ed').textContent");
    t.off();
    expect(text).toBe("HELLO");
  },
  30_000,
);
