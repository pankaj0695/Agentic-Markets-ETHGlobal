// Records a live browser session for the demo video, over the Chrome DevTools protocol (Node 22+, no dependencies).
// A Recorder owns one headless Chrome. It captures screencast frames with their timestamps, draws a visible cursor
// that glides to each target, types at human speed, scrolls smoothly, and writes markers (seconds from the start).
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const VIEW = { width: 1440, height: 864, scale: 1.5 };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Injected into every page: hides the Next.js dev badge and draws the cursor.
const PAGE_SCRIPT = `(() => {
  const css = 'nextjs-portal{display:none!important} #__cur{position:fixed;left:0;top:0;width:26px;height:26px;z-index:2147483647;pointer-events:none;transform:translate(-200px,-200px);filter:drop-shadow(0 2px 6px rgba(0,0,0,.6))} #__rip{position:fixed;z-index:2147483646;pointer-events:none;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:2px solid rgba(255,138,61,.95);opacity:0}';
  const add = () => {
    if (document.getElementById('__cur')) return;
    const s = document.createElement('style'); s.textContent = css; document.documentElement.appendChild(s);
    const c = document.createElement('div'); c.id = '__cur';
    // Inline CSSOM styles: a page's CSP (Stripe) may block the <style> element, never these.
    Object.assign(c.style, { position: 'fixed', left: '0px', top: '0px', width: '26px', height: '26px', zIndex: '2147483647', pointerEvents: 'none', filter: 'drop-shadow(0 2px 6px rgba(0,0,0,.6))' });
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 26 26'); svg.setAttribute('width', '26'); svg.setAttribute('height', '26');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M3 2 L3 21 L8.5 16 L12 24 L15.5 22.5 L12 14.8 L19.5 14.8 Z'); path.setAttribute('fill', '#fff');
    path.setAttribute('stroke', '#111'); path.setAttribute('stroke-width', '1.4'); path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path); c.appendChild(svg);
    document.documentElement.appendChild(c);
    const r = document.createElement('div'); r.id = '__rip';
    Object.assign(r.style, { position: 'fixed', zIndex: '2147483646', pointerEvents: 'none', width: '44px', height: '44px', margin: '-22px 0 0 -22px', borderRadius: '50%', border: '2px solid rgba(255,138,61,.95)', opacity: '0' });
    document.documentElement.appendChild(r);
    const p = window.__curPos || { x: innerWidth * 0.55, y: innerHeight * 0.6 };
    window.__curPos = p; c.style.transform = 'translate(' + p.x + 'px,' + p.y + 'px)';
  };
  window.__curMove = (x, y, ms) => new Promise((res) => {
    add();
    const c = document.getElementById('__cur'); const p = window.__curPos; const t0 = performance.now();
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const step = (now) => {
      const t = Math.min(1, (now - t0) / ms); const e = ease(t);
      const nx = p.x + (x - p.x) * e, ny = p.y + (y - p.y) * e;
      c.style.transform = 'translate(' + nx + 'px,' + ny + 'px)';
      if (t < 1) requestAnimationFrame(step); else { window.__curPos = { x, y }; res(); }
    };
    requestAnimationFrame(step);
  });
  window.__ripple = (x, y) => {
    add(); const r = document.getElementById('__rip'); r.style.left = x + 'px'; r.style.top = y + 'px';
    r.animate([{ opacity: 1, transform: 'scale(.4)' }, { opacity: 0, transform: 'scale(1.6)' }], { duration: 550, easing: 'ease-out' });
  };
  window.__smoothScroll = (to, ms) => new Promise((res) => {
    const from = scrollY, t0 = performance.now();
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const step = (now) => { const t = Math.min(1, (now - t0) / ms); scrollTo(0, from + (to - from) * ease(t)); if (t < 1) requestAnimationFrame(step); else res(); };
    requestAnimationFrame(step);
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add); else add();
})();`;

export class Recorder {
  constructor(name, outDir, port) {
    this.name = name;
    this.outDir = outDir;
    this.port = port;
    this.framesDir = join(outDir, `${name}.frames`);
    this.frames = [];
    this.markers = [];
    this.pending = new Map();
    this.seq = 0;
    this.recording = false;
    this.children = new Map(); // OOPIF sessionId → { parent: sessionId | null, type }
  }

  async start(url) {
    rmSync(this.framesDir, { recursive: true, force: true });
    mkdirSync(this.framesDir, { recursive: true });
    this.profile = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `rec-${this.name}-`));
    this.chrome = spawn(CHROME, [
      "--headless=new", `--remote-debugging-port=${this.port}`, `--user-data-dir=${this.profile}`,
      `--window-size=${VIEW.width},${VIEW.height}`, "--hide-scrollbars", "--force-dark-mode", "--no-first-run",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--lang=en-US", "about:blank",
    ], { stdio: "ignore" });
    let target;
    for (let i = 0; i < 80 && !target; i++) {
      try { target = (await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json()).find((t) => t.type === "page"); }
      catch { await sleep(200); }
    }
    this.ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => this.ws.addEventListener("open", r, { once: true }));
    this.ws.addEventListener("message", (e) => this.#onMessage(JSON.parse(e.data)));
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Emulation.setDeviceMetricsOverride", { width: VIEW.width, height: VIEW.height, deviceScaleFactor: VIEW.scale, mobile: false });
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SCRIPT });
    // Cross-origin iframes (Stripe Elements) run in their own processes: attach to them to reach their DOM.
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    if (url) await this.goto(url, { record: false });
  }

  #onMessage(m) {
    if (m.id && this.pending.has(m.id)) {
      const { resolve, reject } = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) reject(new Error(`${m.error.message} (${m.error.data ?? ""})`)); else resolve(m.result);
      return;
    }
    if (m.method === "Target.attachedToTarget") {
      const { sessionId, targetInfo } = m.params;
      this.children.set(sessionId, { parent: m.sessionId ?? null, type: targetInfo.type });
      this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId).catch(() => {});
      return;
    }
    if (m.method === "Target.detachedFromTarget") { this.children.delete(m.params.sessionId); return; }
    if (m.sessionId) return; // other events from iframe sessions
    if (m.method === "Page.screencastFrame") {
      const { data, metadata, sessionId } = m.params;
      this.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      if (!this.recording) return;
      const file = `${String(this.frames.length).padStart(6, "0")}.jpg`;
      writeFileSync(join(this.framesDir, file), Buffer.from(data, "base64"));
      this.frames.push({ file, t: metadata.timestamp });
    }
    if (m.method === "Page.frameNavigated" && !m.params.frame.parentId) this.url = m.params.frame.url;
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }

  async record() {
    this.recording = true;
    this.t0 = Date.now() / 1000;
    await this.send("Page.startScreencast", { format: "jpeg", quality: 90, maxWidth: VIEW.width * VIEW.scale, maxHeight: VIEW.height * VIEW.scale, everyNthFrame: 1 });
    this.mark("start");
  }

  mark(label) {
    const at = +(Date.now() / 1000 - (this.t0 ?? Date.now() / 1000)).toFixed(2);
    this.markers.push({ at, label });
    console.log(`[${this.name}] ${at.toFixed(1)}s ${label}`);
  }

  async goto(url, { wait = 1500 } = {}) {
    const loaded = new Promise((r) => {
      const h = (e) => { const m = JSON.parse(e.data); if (m.method === "Page.loadEventFired") { this.ws.removeEventListener("message", h); r(); } };
      this.ws.addEventListener("message", h);
    });
    await this.send("Page.navigate", { url });
    await Promise.race([loaded, sleep(20000)]);
    await sleep(wait);
  }

  /** Waits until `js` (an expression) is truthy; returns its value. */
  async waitFor(js, { timeout = 30000, every = 300 } = {}) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { const v = await this.eval(js); if (v) return v; } catch { /* page navigating */ }
      await sleep(every);
    }
    throw new Error(`timed out waiting for ${js}`);
  }

  /** Center of the first element matching a CSS selector, or of the first visible element whose text matches. */
  async locate(target) {
    const js = `(() => {
      const t = ${JSON.stringify(target)};
      let el = null;
      if (t.css) el = document.querySelector(t.css);
      if (!el && t.text) {
        const want = t.text.toLowerCase();
        const pool = [...document.querySelectorAll(t.within || 'button, a, label, [role=button], input, textarea, select, h1, h2, h3, p, span, div')];
        const hits = pool.filter((e) => { const s = (e.innerText || e.value || '').trim().toLowerCase(); const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (t.exact ? s === want : s.includes(want)); });
        const area = (e) => { const r = e.getBoundingClientRect(); return r.width * r.height; };
        el = hits.sort((a, b) => area(a) - area(b))[t.nth || 0] || null;
      }
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top + scrollY, h: r.height };
    })()`;
    return this.waitFor(js, { timeout: target.timeout ?? 20000 });
  }

  /**
   * Finds an element anywhere in the page, iframes and shadow roots included (DOM.getDocument with pierce), and
   * returns its center in viewport coordinates. spec: { ids, names, testids, autocompletes, text } (any may match).
   */
  async deepLocate(spec, { timeout = 20000 } = {}) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        const { root } = await this.send("DOM.getDocument", { depth: -1, pierce: true });
        const hits = [];
        const walk = (n, parent) => {
          const a = {};
          for (let i = 0; i < (n.attributes?.length ?? 0); i += 2) a[n.attributes[i]] = n.attributes[i + 1];
          if (n.nodeType === 1 && (
            spec.ids?.includes(a.id) || spec.names?.includes(a.name) || spec.testids?.includes(a["data-testid"]) ||
            spec.autocompletes?.includes(a.autocomplete) || (spec.ariaLabels && spec.ariaLabels.includes(a["aria-label"]))
          )) hits.push(n.nodeId);
          if (spec.text && n.nodeType === 3 && n.nodeValue.trim() === spec.text && parent) hits.push(parent.nodeId);
          for (const c of n.children ?? []) walk(c, n);
          for (const c of n.shadowRoots ?? []) walk(c, n);
          if (n.contentDocument) walk(n.contentDocument, n);
        };
        walk(root, null);
        for (const nodeId of hits) {
          try {
            const { model } = await this.send("DOM.getBoxModel", { nodeId });
            const q = model.border;
            const x = (q[0] + q[2] + q[4] + q[6]) / 4, y = (q[1] + q[3] + q[5] + q[7]) / 4;
            if (model.width > 0 && model.height > 0) return { x, y, nodeId };
          } catch { /* not rendered */ }
        }
      } catch { /* navigating */ }
      await sleep(400);
    }
    throw new Error(`deepLocate timed out: ${JSON.stringify(spec)}`);
  }

  async deepClick(spec, { moveMs = 700 } = {}) {
    let p = await this.deepLocate(spec);
    if (p.y < 60 || p.y > VIEW.height - 60) {
      await this.send("DOM.scrollIntoViewIfNeeded", { nodeId: p.nodeId }).catch(() => {});
      await sleep(600);
      p = await this.deepLocate(spec);
    }
    await this.moveTo(p.x, p.y, moveMs);
    await sleep(200);
    await this.eval(`window.__ripple(${p.x}, ${p.y})`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
    }
    await sleep(250);
    return p;
  }

  /** Writes a PNG of the viewport and the flattened DOM's inputs and buttons, for debugging a failed step. */
  async dump(label) {
    const s = await this.send("Page.captureScreenshot", { format: "png" }).catch(() => null);
    if (s) writeFileSync(join(this.outDir, `${this.name}-${label}.png`), Buffer.from(s.data, "base64"));
    try {
      const { root } = await this.send("DOM.getDocument", { depth: -1, pierce: true });
      const out = [];
      const walk = (n) => {
        if (n.nodeType === 1 && ["INPUT", "BUTTON", "SELECT", "IFRAME"].includes(n.nodeName)) out.push([n.nodeName, ...(n.attributes ?? [])].join(" "));
        for (const c of n.children ?? []) walk(c);
        for (const c of n.shadowRoots ?? []) walk(c);
        if (n.contentDocument) walk(n.contentDocument);
      };
      walk(root);
      writeFileSync(join(this.outDir, `${this.name}-${label}.dom.txt`), out.join("\n"));
    } catch { /* ignore */ }
  }

  async evalIn(sessionId, expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
    return r.exceptionDetails ? null : r.result.value;
  }

  /** The iframe's top-left in main-page coordinates, through every parent frame. */
  async frameOffset(sessionId) {
    const info = this.children.get(sessionId);
    if (!info) return null;
    const name = await this.evalIn(sessionId, "window.name");
    if (!name) return null;
    const js = `(() => { const f = [...document.querySelectorAll('iframe')].find((f) => f.name === ${JSON.stringify(name)}); if (!f) return null; const r = f.getBoundingClientRect(); return { x: r.left + f.clientLeft, y: r.top + f.clientTop }; })()`;
    const local = info.parent ? await this.evalIn(info.parent, js) : await this.evalIn(undefined, js);
    if (!local) return null;
    if (!info.parent) return local;
    const up = await this.frameOffset(info.parent);
    return up ? { x: local.x + up.x, y: local.y + up.y } : null;
  }

  /**
   * Finds a visible element in the page or any of its iframes. spec: { css: [selectors], text } (exact visible text,
   * smallest element). Returns its center in page coordinates and the session that owns it.
   */
  async frameLocate(spec, { timeout = 20000 } = {}) {
    const js = `(() => {
      const spec = ${JSON.stringify(spec)};
      const vis = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden'; };
      let el = null;
      for (const s of spec.css || []) { el = [...document.querySelectorAll(s)].find(vis); if (el) break; }
      if (!el && spec.text) {
        const want = spec.text.trim().toLowerCase();
        const hits = [...document.querySelectorAll('button, label, span, div, p, a')].filter((e) => vis(e) && (e.innerText || '').trim().toLowerCase() === want);
        hits.sort((a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return ra.width * ra.height - rb.width * rb.height; });
        el = hits[0] || null;
      }
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: innerHeight };
    })()`;
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const main = await this.evalIn(undefined, js).catch(() => null);
      if (main) return { x: main.x, y: main.y, session: undefined };
      for (const [sid, info] of this.children) {
        if (info.type !== "iframe") continue;
        const hit = await this.evalIn(sid, js).catch(() => null);
        if (!hit) continue;
        const off = await this.frameOffset(sid).catch(() => null);
        if (off) return { x: hit.x + off.x, y: hit.y + off.y, session: sid };
      }
      await sleep(400);
    }
    throw new Error(`frameLocate timed out: ${JSON.stringify(spec)}`);
  }

  async frameClick(spec, { moveMs = 700, timeout } = {}) {
    const p = await this.frameLocate(spec, { timeout });
    await this.moveTo(p.x, p.y, moveMs);
    await sleep(200);
    await this.eval(`window.__ripple(${p.x}, ${p.y})`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
    }
    await sleep(300);
    return p;
  }

  /** Types into the focused field of the frame that owns it. */
  async typeIn(session, text, { cps = 16 } = {}) {
    for (const ch of text) {
      await this.send("Input.insertText", { text: ch }, session);
      await sleep(1000 / cps * (0.6 + Math.random() * 0.8));
    }
  }

  async moveTo(x, y, ms = 700) {
    await this.eval(`window.__curMove(${x}, ${y}, ${ms})`);
  }

  async click(target, { moveMs = 750, pause = 250 } = {}) {
    let p = await this.locate(target);
    if (p.y < 90 || p.y > VIEW.height - 90) {
      await this.scrollTo(Math.max(0, p.top - VIEW.height * 0.45), 1100);
      p = await this.locate(target);
    }
    await this.moveTo(p.x, p.y, moveMs);
    await sleep(pause);
    // The page polls and re-renders; if the target moved while the cursor travelled, follow it before pressing.
    for (let i = 0; i < 4; i++) {
      const q = await this.locate(target);
      if (Math.abs(q.x - p.x) < 4 && Math.abs(q.y - p.y) < 4) break;
      p = q;
      await this.moveTo(p.x, p.y, 220);
      await sleep(120);
    }
    await this.eval(`window.__ripple(${p.x}, ${p.y})`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
    }
    await sleep(200);
    return p;
  }

  async type(text, { cps = 16 } = {}) {
    for (const ch of text) {
      await this.send("Input.insertText", { text: ch });
      await sleep(1000 / cps * (0.6 + Math.random() * 0.8));
    }
  }

  async scrollTo(y, ms = 1400) {
    await this.eval(`window.__smoothScroll(${y}, ${ms})`);
    await sleep(150);
  }

  /** Scrolls so the target sits `offset` px from the top of the viewport. */
  async scrollToTarget(target, { offset = 140, ms = 1400 } = {}) {
    const p = await this.locate(target);
    const y = Math.max(0, p.top - offset);
    await this.scrollTo(y, ms);
  }

  async stop() {
    this.mark("end");
    this.recording = false;
    await this.send("Page.stopScreencast").catch(() => {});
    writeFileSync(join(this.outDir, `${this.name}.frames.json`), JSON.stringify({ t0: this.t0, frames: this.frames }, null, 1));
    writeFileSync(join(this.outDir, `${this.name}.markers.json`), JSON.stringify(this.markers, null, 1));
  }

  async close() {
    try { this.ws.close(); } catch { /* closed */ }
    this.chrome.kill("SIGKILL");
    await sleep(300);
    rmSync(this.profile, { recursive: true, force: true });
  }
}
