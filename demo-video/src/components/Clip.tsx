import { Video } from "@remotion/media";
import { interpolate, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { EASE_IN_OUT } from "../theme";

/** A zoom keyframe: at `t` seconds into the clip, show the page at scale `s` centered on (x, y) in 0..1. */
export type Zoom = { t: number; s: number; x: number; y: number };

const zoomAt = (keys: Zoom[], t: number) => {
  if (keys.length === 0) return { s: 1, x: 0.5, y: 0.5 };
  const times = keys.map((k) => k.t);
  if (keys.length === 1 || t <= times[0]) return keys[0];
  const prop = (p: "s" | "x" | "y") =>
    interpolate(t, times, keys.map((k) => k[p]), { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: EASE_IN_OUT });
  return { s: prop("s"), x: prop("x"), y: prop("y") };
};

/**
 * A segment of a recording: `from`–`to` seconds of the source played at `rate`, filling the parent box, with
 * optional smooth zooms. The parent decides the duration (it should be (to - from) / rate seconds).
 */
export const Clip: React.FC<{ src: string; from: number; rate?: number; zoom?: Zoom[]; width: number; height: number }> = ({
  src,
  from,
  rate = 1,
  zoom = [],
  width,
  height,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const z = zoomAt(zoom, frame / fps);
  // Keep the focus point centered, but never pull an edge of the page into view.
  const tx = Math.min(0, Math.max(width - width * z.s, width / 2 - z.x * width * z.s));
  const ty = Math.min(0, Math.max(height - height * z.s, height / 2 - z.y * height * z.s));
  return (
    <div style={{ position: "absolute", left: 0, top: 0, width, height, transformOrigin: "0 0", translate: `${tx}px ${ty}px`, scale: String(z.s) }}>
      <Video src={staticFile(`rec/${src}`)} trimBefore={Math.round(from * fps)} playbackRate={rate} muted style={{ width, height }} objectFit="cover" />
    </div>
  );
};
