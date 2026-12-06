// Builds script/CredETH-voiceover-script.pdf: one block per scene with its start and end time in the video, what is
// on screen, and the line to read. Scene lengths come from the Remotion compositions (scene-NN-<id>).
//   node script/build.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve("script");
const vo = JSON.parse(readFileSync(join(here, "voiceover.json"), "utf8"));
const listing = execFileSync("npx", ["remotion", "compositions", "src/index.ts"], { encoding: "utf8" });
const durs = new Map();
for (const line of listing.split("\n")) {
  const m = line.match(/scene-\d+-([a-z-]+)\s+30\s+1920x1080\s+(\d+)/);
  if (m) durs.set(m[1], Number(m[2]));
}
const fmt = (f) => { const s = f / 30; return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`; };
const words = (t) => t.split(/\s+/).filter(Boolean).length;
const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");

let at = 0;
const rows = vo.scenes.map((s, i) => {
  const d = durs.get(s.id);
  if (!d) throw new Error(`no composition for scene ${s.id}:\n${listing}`);
  const row = { ...s, n: i + 1, from: at, to: at + d, secs: d / 30, wps: words(s.vo) / (d / 30) };
  at += d;
  return row;
});
const total = fmt(at);

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: A4; margin: 16mm 16mm 18mm; }
body { font-family: -apple-system, "Helvetica Neue", Arial, sans-serif; color: #1b1612; font-size: 11pt; }
h1 { font-size: 22pt; margin: 0; letter-spacing: -0.02em; }
h1 span { color: #e8621a; }
.sub { color: #6b625a; margin: 6px 0 18px; font-size: 10.5pt; line-height: 1.5; }
.tips { border: 1px solid #eadfd6; background: #fbf7f3; border-radius: 8px; padding: 10px 14px; font-size: 9.5pt; color: #4a423b; line-height: 1.55; margin-bottom: 18px; }
.scene { page-break-inside: avoid; border-top: 1px solid #e6ddd5; padding: 12px 0 14px; display: grid; grid-template-columns: 92px 1fr; gap: 14px; }
.time { font-family: "SF Mono", Menlo, monospace; font-size: 11pt; font-weight: 600; color: #e8621a; }
.time small { display: block; color: #8a8077; font-weight: 400; font-size: 8.5pt; margin-top: 3px; }
.name { font-weight: 600; font-size: 12pt; }
.screen { color: #6b625a; font-size: 9.5pt; margin: 4px 0 8px; line-height: 1.45; }
.screen b { font-weight: 600; color: #4a423b; }
.vo { font-size: 12.5pt; line-height: 1.55; }
.pace { font-size: 8.5pt; color: #8a8077; margin-top: 5px; }
</style></head><body>
<h1>Cred<span>ETH</span>: demo voiceover script</h1>
<div class="sub">For <b>CredETH-demo.mp4</b> (1920×1080, 30 fps, ${total}). Times are where each line starts and ends in the video. The video has no audio track: record this voiceover and lay it from 0:00.</div>
<div class="tips">Read at a calm, even pace (about 2.4 words a second). Each scene fades in and out, so a line can start up to half a second late or end half a second early without clashing. Footage marked with a speed badge (2×, 8×) is sped up; the voiceover runs at normal speed.</div>
${rows.map((r) => `<div class="scene">
  <div class="time">${fmt(r.from)}<small>to ${fmt(r.to)}<br>${r.secs.toFixed(1)} s</small></div>
  <div>
    <div class="name">${r.n}. ${esc(r.name)}</div>
    <div class="screen"><b>On screen:</b> ${esc(r.onScreen)}</div>
    <div class="vo">“${esc(r.vo)}”</div>
    <div class="pace">${words(r.vo)} words · ${r.wps.toFixed(1)} words a second</div>
  </div>
</div>`).join("\n")}
</body></html>`;

writeFileSync(join(here, "voiceover.html"), html);
const out = join(here, "CredETH-voiceover-script.pdf");
execFileSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", "--disable-gpu", "--no-pdf-header-footer", `--print-to-pdf=${out}`, `file://${join(here, "voiceover.html")}`], { stdio: "ignore" });
for (const r of rows) console.log(`${fmt(r.from)}–${fmt(r.to)}  ${r.id.padEnd(15)} ${r.secs.toFixed(1)}s  ${r.wps.toFixed(2)} w/s`);
console.log(`total ${total} -> ${out}`);
