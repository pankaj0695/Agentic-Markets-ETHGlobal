// Turns <name>.frames/ + <name>.frames.json into public/rec/<name>.mp4 at a constant 30 fps (each frame held until
// the next one arrived), using the ffmpeg that ships with Remotion.
//   node recorder/encode.mjs <recDir> <name> [<name> …]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const [recDir, ...names] = process.argv.slice(2);
const out = resolve("public/rec");
mkdirSync(out, { recursive: true });

for (const name of names) {
  const { t0, frames } = JSON.parse(readFileSync(join(recDir, `${name}.frames.json`), "utf8"));
  const markers = JSON.parse(readFileSync(join(recDir, `${name}.markers.json`), "utf8"));
  const end = t0 + markers.at(-1).at;
  const dir = resolve(join(recDir, `${name}.frames`));
  const lines = [];
  // The first frame is shown from t0, so the video's clock matches the markers.
  frames.forEach((f, i) => {
    const from = i === 0 ? t0 : f.t;
    const to = i + 1 < frames.length ? frames[i + 1].t : end;
    lines.push(`file '${join(dir, f.file)}'`, `duration ${Math.max(0.001, to - from).toFixed(4)}`);
  });
  lines.push(`file '${join(dir, frames.at(-1).file)}'`);
  const list = join(recDir, `${name}.concat.txt`);
  writeFileSync(list, lines.join("\n"));
  execFileSync("npx", ["remotion", "ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
    "-vf", "scale=2160:1296:flags=lanczos,format=yuv420p", "-fps_mode", "cfr", "-r", "30", "-c:v", "libx264", "-preset", "medium", "-crf", "16",
    "-movflags", "+faststart", join(out, `${name}.mp4`)], { stdio: "inherit" });
  writeFileSync(join(out, `${name}.markers.json`), JSON.stringify(markers, null, 1));
  console.log(`encoded ${name}: ${frames.length} frames, ${(end - t0).toFixed(1)} s`);
}
