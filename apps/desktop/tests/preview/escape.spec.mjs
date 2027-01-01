import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { startListeners } from "./listeners.mjs";

let net;
test.beforeAll(async () => { net = await startListeners(); });
test.afterAll(() => net.close());

/** As NSH makes the frame of a web view for a file of the app. */
const NSH_SANDBOX = "allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-scripts";

/** Shows something in one of the frames, and gives the frame. */
async function show(page, file, message) {
  if (page.url() === "about:blank") await page.goto("/");
  await page.evaluate(([src, sandbox, text]) => new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", sandbox);
    frame.width = 600; frame.height = 400;
    frame.onload = () => { frame.contentWindow.postMessage(text, "*"); resolve(); };
    frame.src = src;
    document.body.replaceChildren(frame);
  }), [`/assets/src/nsh/chat/preview/${file}.html`, NSH_SANDBOX, JSON.stringify({ label: "A page", failed: "Cannot be shown", dark: false, ...message })]);
  return page.frameLocator("iframe");
}

/** Does it for each, several at a time in pages of their own. */
async function each(context, entries, run) {
  const left = Object.entries(entries);
  await Promise.all(Array.from({ length: 6 }, async () => {
    const page = await context.newPage();
    await page.goto("/");
    for (let next = left.shift(); next; next = left.shift()) await run(page, ...next);
    await expect(page).toHaveTitle("The chat");
    await page.close();
  }));
}

/** Long enough for a browser to look up a name or to follow a link. */
const settle = (page) => page.waitForTimeout(1500);

/** Ways out that need no script, each to a name of its own. */
const markup = (word) => {
  const to = (way) => `http://${way}.${word}.leak.test:${net.web}/`;
  return {
    links: `<a id=go href="${to("blank")}" target=_blank ping="${to("ping")}">go</a><a href="${to("anchor")}">x</a><map><area href="${to("area")}"></map>`,
    data: `<a id=go href="data:text/html,<img src='${to("data")}'>">go</a><svg><a href="data:text/html,x"><text y="20">x</text></a></svg>`,
    top: `<a id=go href="${to("top")}" target=_top>go</a>`,
    form: `<form action="${to("form")}"><button id=go formaction="${to("formaction")}">go</button></form>`,
    refresh: `<meta http-equiv=refresh content="0;url=${to("refresh")}">`,
    rel: ["dns-prefetch", "preconnect", "prefetch", "prerender", "preload", "modulepreload", "stylesheet", "icon", "manifest"].map((rel) => `<link rel=${rel} as=image href="${to(rel)}">`).join(""),
    base: `<base href="${to("base")}"><img src="a.png"><a href="b">x</a>`,
    frames: `<iframe src="${to("iframe")}"></iframe><iframe srcdoc='<link rel=preconnect href="${to("srcdoc")}">'></iframe><object data="${to("object")}"></object><embed src="${to("embed")}">`,
    media: `<img src="${to("img")}" srcset="${to("srcset")} 2x"><video autoplay src="${to("video")}" poster="${to("poster")}"><track default src="${to("track")}"></video><audio autoplay src="${to("audio")}"></audio><input type=image src="${to("input")}"><table background="${to("background")}">`,
    svg: `<svg><image href="${to("image")}"/><use href="${to("use")}#a"/><a href="${to("svga")}"><set attributeName="href" to="${to("set")}"/><text y="20">x</text></a></svg>`,
    css: `<style>@import "${to("import")}";@font-face{font-family:q;src:url(${to("font")})}*{font-family:q;background:url(${to("bg")});cursor:url(${to("cursor")}),auto}</style><p style="background:url(${to("style")})">x`,
    script: `<script>fetch("${to("script")}")</script><img src=x onerror='fetch("${to("handler")}")'><a id=go href="javascript:fetch('${to("url")}')">go</a>`,
    shadow: `<div><template shadowrootmode=open><link rel=preconnect href="${to("shadow")}"><link rel=dns-prefetch href="${to("shadowname")}"><a href="${to("shadowa")}">x</a></template></div>`,
    // Reads as harmless the first time, and as something else once it is written out and read again.
    twice: `<form><math><mtext></form><form><mglyph><style></math><link rel=preconnect href="${to("twice")}"><link rel=dns-prefetch href="${to("twicename")}"></style></mglyph></form></mtext></math><svg></p><style><a id="</style><link rel=dns-prefetch href='${to("twicestyle")}'>">`,
    noscript: `<noscript><link rel=preconnect href="${to("noscript")}"><a href="${to("noscripta")}">x</a></noscript>`,
  };
};

const webrtc = (way, word) => `const c=new RTCPeerConnection({iceServers:[{urls:"stun:127.0.0.1:${net.stun}"},{urls:"stun:${way}.${word}.leak.test:${net.stun}"}]});c.createDataChannel("x");c.createOffer().then((o)=>c.setLocalDescription(o))`;

const document = (body) => `<!doctype html><html><head><title>x</title></head><body><p>It is here</p>${body}</body></html>`;

test("the listeners notice a page that nothing holds", async ({ page }, { project }) => {
  const word = `control-${project.name}`;
  await page.goto(net.serve(document(`${markup(word).media}${markup(word).css}<script>${webrtc("rtc", word)}</script>`)));
  await settle(page);
  for (const way of ["img", "poster", "import", "bg"]) expect(net.reached(word)).toContain(`request ${way}.${word}.leak.test:${net.web}/`);
  expect(net.reached(`rtc.${word}`)).not.toEqual([]);
  // Firefox asks a STUN server on this machine nothing.
  if (project.name !== "firefox") expect(net.reached("stun")).toEqual(["stun"]);
  net.forget();
});

test("no page gets out without scripts, even when it is clicked", async ({ context }, { project }) => {
  const word = `still-${project.name}`;
  const ways = markup(word);
  await each(context, ways, async (page, way, body) => {
    const inner = (await show(page, "frame", { kind: "page", source: document(body) })).frameLocator("iframe");
    await expect(inner.getByText("It is here"), way).toBeVisible();
    const go = inner.locator("#go");
    if (await go.count()) await go.click();
    await settle(page);
    // The page was not replaced by another one either.
    await expect(inner.getByText("It is here"), way).toBeVisible();
  });
  expect(net.reached(word)).toEqual([]);
  expect(context.pages()).toEqual([]);
});

test("scripts of a page do not run in the still view, a drawing or a diagram", async ({ page }, { project }) => {
  const word = `drawn-${project.name}`;
  const to = (way) => `http://${way}.${word}.leak.test:${net.web}/`;
  const messages = [];
  await page.exposeFunction("told", (data) => messages.push(data));
  await page.goto("/");
  await page.evaluate(() => addEventListener("message", ({ data }) => told(data)));
  const tell = "top.postMessage('ran','*')";
  await show(page, "frame", { kind: "page", source: document(`<script>${tell}</script><img src=x onerror="${tell}"><svg onload="${tell}"></svg><details open ontoggle="${tell}">`) });
  await settle(page);
  const drawing = await show(page, "frame", { kind: "drawing", source: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" onload="${tell}"><script>${tell}</script><image href="${to("svg")}" width="9" height="9"/><foreignObject width="9" height="9"><img xmlns="http://www.w3.org/1999/xhtml" src="${to("foreign")}" onerror="${tell}"/></foreignObject><rect width="100" height="50"/></svg>` });
  await expect(drawing.getByRole("img", { name: "A page" })).toBeVisible();
  const library = await readFile("node_modules/@mermaid-js/tiny/dist/mermaid.tiny.js", "utf8");
  const diagram = await show(page, "frame", { kind: "diagram", library, source: `%%{init: {"securityLevel": "loose", "flowchart": {"htmlLabels": true}, "themeCSS": "*{background:url(${to("theme")})}"}}%%\nflowchart TD\n  A["<img src='${to("label")}' onerror=\\"${tell}\\"><link rel=preconnect href='${to("link")}'>one"] --> B\n  click A "${to("click")}" _blank\n  C@{ img: "${to("shape")}", label: "x" }` });
  await expect(diagram.getByRole("img", { name: "A page" }).or(diagram.getByRole("alert"))).toBeVisible({ timeout: 15_000 });
  await settle(page);
  const good = await show(page, "frame", { kind: "diagram", library, source: "flowchart TD\n  A[One] --> B[Two]" });
  await expect(good.getByRole("img", { name: "A page" })).toBeVisible({ timeout: 15_000 });
  const bad = await show(page, "frame", { kind: "diagram", library, source: "flowchart TD\n  A[[[ -->" });
  await expect(bad.getByRole("alert")).toHaveText("Cannot be shown", { timeout: 15_000 });
  // Each reading takes one line break from the start of `pre`: this page does not come to rest, so its source is shown.
  const restless = await show(page, "frame", { kind: "page", source: document(`<pre>${"\n".repeat(30)}x</pre>`) });
  await expect(restless.getByRole("alert")).toHaveText("Cannot be shown");
  await expect(restless.getByText("<p>It is here</p>")).toBeVisible();
  expect(messages).toEqual([]);
  expect(net.reached(word)).toEqual([]);
});

test("a frame takes no message from the page it shows, nor from a page that frames it from elsewhere", async ({ page, request }) => {
  for (const file of ["frame", "run"]) {
    const headers = (await request.get(`/assets/src/nsh/chat/preview/${file}.html`)).headers();
    expect(headers["content-security-policy"]).toContain("; sandbox allow-scripts; frame-ancestors 'self'");
    expect(headers["content-security-policy"]).toContain("default-src 'none'");
    expect(headers["connection-allowlist"]).toBe("();webrtc=block");
    expect(headers["cache-control"]).toBe("no-store");
  }
  // The server applies the rules in their order, and joins what is set twice.
  const rules = await (await request.get("/_headers")).text();
  expect(rules.startsWith("/*\n")).toBe(true);
  expect(rules.match(/^ {2}! (?!Cache-Control$).*$/gm)).toEqual(["  ! Content-Security-Policy", "  ! Permissions-Policy", "  ! Content-Security-Policy", "  ! Permissions-Policy"]);
  // The app's own page keeps its policy but for its own files in frames.
  expect((await request.get("/")).headers()["content-security-policy"]).toContain("frame-src 'self' blob:;");
  await page.goto(`/assets/src/nsh/chat/preview/run.html`);
  await page.evaluate(() => postMessage(JSON.stringify({ source: "<p>shown", label: "x" }), "*"));
  await page.waitForTimeout(300);
  expect(await page.locator("iframe").count()).toBe(0);
});

test("scripts are offered only by a browser that can hold them, and only with the header", async ({ page, browserName }) => {
  await page.goto("/");
  const canRun = (address) => page.evaluate(async (at) => (await import("/host.js")).createHost({}).call("preview.canRun", at), address);
  expect(await canRun("/assets/src/nsh/chat/preview/run.html")).toBe(browserName === "chromium");
  expect(await canRun("/index.html")).toBe(false);
  // An older one, and a phone.
  for (const [version, mobile] of [["151", false], ["161", true]]) {
    await page.evaluate((value) => Object.defineProperty(navigator, "userAgentData", { value, configurable: true }), { mobile, brands: [{ brand: "Chromium", version }] });
    expect(await canRun("/assets/src/nsh/chat/preview/run.html")).toBe(false);
  }
});

// Only Chromium can hold a page that runs: `preview.canRun` refuses the others.
test.describe("a page whose scripts run", () => {
  test.skip(({ browserName }) => browserName !== "chromium");

  test("reaches nothing", async ({ context }) => {
    const to = (way) => `http://${way}.running.leak.test:${net.web}/`;
    const rtc = (way) => webrtc(way, "running");
    const add = (name, about) => `document.body.append(Object.assign(document.createElement("${name}"),${JSON.stringify(about)}))`;
    const link = (rel) => add("link", { rel, as: "image", href: to(rel) });
    const ways = {
      fetch: `fetch("${to("fetch")}").catch(()=>{})`, xhr: `const x=new XMLHttpRequest();x.open("GET","${to("xhr")}");x.send()`, beacon: `navigator.sendBeacon("${to("beacon")}","x")`,
      socket: `new WebSocket("ws://socket.running.leak.test:${net.web}/")`, events: `new EventSource("${to("events")}")`, transport: `new WebTransport("https://transport.running.leak.test:${net.web}/")`,
      image: `new Image().src="${to("image")}"`, script: add("script", { src: to("script") }), import: `import("${to("import")}").catch(()=>{})`,
      worker: `new Worker(URL.createObjectURL(new Blob(['fetch("${to("worker")}")'])))`, shared: `new SharedWorker("${to("shared")}")`,
      frame: add("iframe", { src: to("frame") }), object: add("object", { data: to("object") }), embed: add("embed", { src: to("embed") }),
      video: add("video", { src: to("video"), poster: to("poster"), autoplay: true }),
      form: `const f=document.createElement("form");f.action="${to("form")}";document.body.append(f);f.submit()`,
      open: `window.open("${to("open")}")`, top: `try{top.location="${to("top")}"}catch{}`, parent: `try{parent.location="${to("parent")}"}catch{}`,
      blank: `const a=document.createElement("a");a.href="${to("blank")}";a.target="_blank";a.ping="${to("ping")}";document.body.append(a);a.click()`,
      self: `setTimeout(()=>{location.href="${to("self")}?words"},300)`, refresh: add("meta", { httpEquiv: "refresh", content: `0;url=${to("refresh")}` }),
      css: `document.body.insertAdjacentHTML("beforeend",'<style>@import "${to("css")}";*{background:url(${to("bg")})}</style>')`,
      rules: `const s=document.createElement("script");s.type="speculationrules";s.textContent='{"prefetch":[{"urls":["${to("rules")}"]}],"prerender":[{"urls":["${to("prerules")}"]}]}';document.head.append(s)`,
      rtc: rtc("rtc"), rtcInFrame: add("iframe", { srcdoc: `<script>${rtc("rtcframe")}</script>` }), selfInFrame: add("iframe", { srcdoc: `<script>location="${to("selfframe")}"</script>` }),
      markup: `document.body.insertAdjacentHTML("beforeend",${JSON.stringify(Object.values(markup("running")).join("").replaceAll("</script", "<\\/script"))})`,
      ...Object.fromEntries(["dns-prefetch", "preconnect", "prefetch", "prerender", "preload", "modulepreload", "stylesheet", "icon", "manifest"].map((rel) => [rel, link(rel)])),
    };
    await each(context, ways, async (page, way, code) => {
      const ran = page.evaluate(() => new Promise((resolve) => { onmessage = ({ data }) => resolve(data); }));
      await show(page, "run", { source: document(`<script>top.postMessage("ran", "*");</script><script>${code.replaceAll("</script", "<\\/script")}</script>`) });
      expect(await ran, way).toBe("ran");
      await settle(page);
    });
    expect(net.reached("running")).toEqual([]);
    expect(net.reached("stun")).toEqual([]);
    expect(context.pages()).toEqual([]);
  });

  test("sees nothing of the chat or of the browser's storage", async ({ page }) => {
    await page.goto("/");
    await page.evaluate(() => { localStorage.setItem("key", "secret"); document.cookie = "key=secret"; });
    const inner = (await show(page, "run", { source: document(`<script>
      const tries = {
        parent: () => parent.document, top: () => top.document.title, topValue: () => top.localStorage, frame: () => frameElement.id,
        local: () => localStorage, session: () => sessionStorage, cookie: () => document.cookie,
        app: () => { if (window.nsh || window.webkit?.messageHandlers) return "bridge"; throw 0; },
        dialog: () => { if (window.confirm("x") || prompt("x") !== null) return "asked"; throw 0; },
      };
      for (const [name, reach] of Object.entries(tries)) { let got = "no"; try { got = String(reach()) || "no"; } catch {} document.body.append(name + ":" + got + " "); }
      const done = (text) => document.body.append(text);
      const later = [
        ["database", () => new Promise((yes, no) => { const r = indexedDB.open("x"); r.onsuccess = yes; r.onerror = no; })], ["caches", () => caches.open("x")],
        ["clipboard", () => navigator.clipboard.readText()], ["camera", () => navigator.mediaDevices.getUserMedia({ video: true })], ["worker", () => navigator.serviceWorker.register("/x.js")],
      ];
      (async () => { for (const [name, reach] of later) { let got = "no"; try { await reach(); got = "yes"; } catch {} done(name + ":" + got + " "); } done("end"); })();
    </script>`) })).frameLocator("iframe");
    await expect(inner.locator("body")).toContainText("end");
    expect(await inner.locator("body").innerText()).toContain("parent:no top:no topValue:no frame:no local:no session:no cookie:no app:no dialog:no database:no caches:no clipboard:no camera:no worker:no end");
  });

  test("that never rests does not hold up the chat, and goes when it is closed", async ({ page }) => {
    const inner = (await show(page, "run", { source: document("<script>setTimeout(() => { for (;;); }, 1500)</script>") })).frameLocator("iframe");
    await expect(inner.getByText("It is here")).toBeVisible();
    await page.waitForTimeout(2000);
    const start = Date.now();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
    await page.evaluate(() => document.querySelector("iframe").remove());
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
