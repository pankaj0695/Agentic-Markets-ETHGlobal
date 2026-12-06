import { linearTiming, TransitionSeries } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { EASE_OUT, FPS } from "../theme";
import { BrowserFrame } from "./BrowserFrame";
import { Clip, type Zoom } from "./Clip";
import { StepHeader } from "./Overlays";

/** A cut from a recording: source seconds `from`–`to`, played at `rate`. Zoom times are seconds into the cut as shown. */
export type Seg = { src: string; from: number; to: number; rate?: number; url: string; zoom?: Zoom[] };

/** Frames a short crossfade between two cuts of the same window overlaps. */
export const XF = 8;
export const segFrames = (s: Seg) => Math.round(((s.to - s.from) / (s.rate ?? 1)) * FPS);
export const footageFrames = (segs: Seg[]) => segs.reduce((a, s) => a + segFrames(s), 0) - XF * (segs.length - 1);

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
