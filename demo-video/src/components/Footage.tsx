import { linearTiming, TransitionSeries } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { C, EASE_OUT, FPS, MONO } from "../theme";
import { BrowserFrame } from "./BrowserFrame";
import { Clip, type Zoom } from "./Clip";
import { StepHeader } from "./Overlays";

/** A cut from a recording: source seconds `from`–`to`, played at `rate`. Zoom times are seconds into the cut as shown. */
export type Seg = { src: string; from: number; to: number; rate?: number; url: string; zoom?: Zoom[] };

/** Frames a short crossfade between two cuts of the same window overlaps. */
export const XF = 8;
export const segFrames = (s: Seg) => Math.round(((s.to - s.from) / (s.rate ?? 1)) * FPS);
export const footageFrames = (segs: Seg[]) => segs.reduce((a, s) => a + segFrames(s), 0) - XF * (segs.length - 1);

const Speed: React.FC<{ rate: number }> = ({ rate }) => {
  const frame = useCurrentFrame();
  const o = interpolate(frame, [6, 18], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  if (rate <= 1.05) return null;
  return (
    <div style={{ position: "absolute", right: 16, bottom: 14, opacity: o, fontFamily: MONO, fontSize: 15, color: C.ink2, padding: "5px 11px", borderRadius: 999, background: "rgba(0,0,0,0.66)", border: `1px solid ${C.line2}`, display: "flex", gap: 7, alignItems: "center" }}>
      <svg width="14" height="10" viewBox="0 0 16 12"><path d="M1 1l6 5-6 5zM8 1l6 5-6 5z" fill={C.ink2} /></svg>
      {Number.isInteger(rate) ? rate : rate.toFixed(1)}×
    </div>
  );
};

/** One browser window playing a list of cuts, crossfading between them. */
export const Footage: React.FC<{ segs: Seg[]; x: number; y: number; width: number; label?: string; labelColor?: string }> = ({ segs, x, y, width, label, labelColor }) => {
  const h = Math.round(width * 0.6);
  return (
    <TransitionSeries>
      {segs.flatMap((s, i) => {
        const seq = (
          <TransitionSeries.Sequence key={`s${i}`} durationInFrames={segFrames(s)}>
            <BrowserFrame url={s.url} width={width} x={x} y={y} label={label} labelColor={labelColor}>
              <Clip src={s.src} from={s.from} rate={s.rate} zoom={s.zoom} width={width} height={h} />
              <Speed rate={s.rate ?? 1} />
            </BrowserFrame>
          </TransitionSeries.Sequence>
        );
        return i === 0 ? [seq] : [<TransitionSeries.Transition key={`t${i}`} presentation={fade()} timing={linearTiming({ durationInFrames: XF })} />, seq];
      })}
    </TransitionSeries>
  );
};

/** The frame of a live-footage scene: background, the step header, a fade in and out, and whatever plays on top. */
export const LiveScene: React.FC<{ step?: string; title: string; children: React.ReactNode }> = ({ step, title, children }) => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const o = Math.min(
    interpolate(frame, [0, 14], [0, 1], { extrapolateRight: "clamp", easing: EASE_OUT }),
    interpolate(frame, [durationInFrames - 12, durationInFrames], [1, 0], { extrapolateLeft: "clamp" }),
  );
  const lift = interpolate(frame, [0, 22], [24, 0], { extrapolateRight: "clamp", easing: EASE_OUT });
  return (
    <AbsoluteFill>
      <StepHeader step={step} title={title} dur={durationInFrames} />
      <AbsoluteFill style={{ opacity: o, translate: `0 ${lift}px` }}>{children}</AbsoluteFill>
    </AbsoluteFill>
  );
};
