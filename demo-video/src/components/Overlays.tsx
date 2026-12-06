import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { C, EASE_OUT, MONO, SANS } from "../theme";

/** Fades and lifts in over `inF` frames from `at`, fades out over the last 12 frames before `at + dur`. */
export const useReveal = (at: number, dur: number) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const sp = spring({ frame: frame - at, fps, config: { damping: 200, mass: 0.7 } });
  const out = interpolate(frame, [at + dur - 12, at + dur], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  return { opacity: Math.min(sp, out), lift: (1 - sp) * 18, visible: frame >= at && frame < at + dur };
};

/** A glass callout card with an accent rail: a short title and an optional line of detail. */
export const Callout: React.FC<{
  at: number;
  dur: number;
  x: number;
  y: number;
  title: string;
  body?: string;
  color?: string;
  width?: number;
  icon?: React.ReactNode;
}> = ({ at, dur, x, y, title, body, color = C.accent, width = 440, icon }) => {
  const { opacity, lift, visible } = useReveal(at, dur);
  if (!visible) return null;
  return (
    <div
      style={{
        position: "absolute",
        left: x,
        top: y,
        width,
        opacity,
        translate: `0 ${lift}px`,
        padding: "20px 24px 20px 26px",
        borderRadius: 18,
        background: "rgba(16,12,10,0.86)",
        border: `1px solid ${C.line2}`,
        boxShadow: `0 24px 70px rgba(0,0,0,0.6), 0 0 40px ${color}22`,
        backdropFilter: "blur(14px)",
        fontFamily: SANS,
        display: "flex",
        gap: 16,
      }}
    >
      <div style={{ width: 4, borderRadius: 2, background: color, boxShadow: `0 0 16px ${color}` }} />
      {icon && <div style={{ color, marginTop: 2 }}>{icon}</div>}
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 27, fontWeight: 600, color: C.ink, letterSpacing: "-0.01em", lineHeight: 1.2 }}>{title}</div>
        {body && <div style={{ fontSize: 20, color: C.muted, marginTop: 7, lineHeight: 1.4 }}>{body}</div>}
      </div>
    </div>
  );
};

/** The scene header: step counter in mono, a title, and the live badge on the right. */
export const StepHeader: React.FC<{ step?: string; title: string; dur: number; badge?: string }> = ({ step, title, dur, badge = "LIVE · Hedera testnet · Stripe test mode" }) => {
  const frame = useCurrentFrame();
  const inO = interpolate(frame, [0, 18], [0, 1], { extrapolateRight: "clamp", easing: EASE_OUT });
  const out = interpolate(frame, [dur - 10, dur], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const o = Math.min(inO, out);
  const pulse = 0.55 + 0.45 * Math.abs(Math.sin(frame / 14));
  return (
    <div style={{ position: "absolute", left: 210, right: 210, top: 30, height: 64, display: "flex", alignItems: "center", opacity: o, translate: `0 ${(1 - inO) * -10}px` }}>
      {step && (
        <div style={{ fontFamily: MONO, fontSize: 20, letterSpacing: "0.16em", color: C.accent, marginRight: 22, padding: "7px 14px", border: `1px solid rgba(255,122,46,0.35)`, borderRadius: 999, background: "rgba(255,122,46,0.08)" }}>
          {step}
        </div>
      )}
      <div style={{ fontFamily: SANS, fontSize: 38, fontWeight: 500, color: C.ink, letterSpacing: "-0.02em" }}>{title}</div>
      <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 10, fontFamily: MONO, fontSize: 16, letterSpacing: "0.1em", color: C.muted }}>
        <span style={{ width: 9, height: 9, borderRadius: 5, background: C.lender, opacity: pulse, boxShadow: `0 0 12px ${C.lender}` }} />
        {badge}
      </div>
    </div>
  );
};

/** A speed badge shown while footage plays faster than real time. */
export const SpeedBadge: React.FC<{ rate: number; at?: number; dur: number; x: number; y: number }> = ({ rate, at = 0, dur, x, y }) => {
  const { opacity, visible } = useReveal(at, dur);
  if (!visible || rate <= 1.05) return null;
  return (
    <div style={{ position: "absolute", left: x, top: y, opacity, fontFamily: MONO, fontSize: 17, color: C.ink2, padding: "6px 12px", borderRadius: 999, background: "rgba(0,0,0,0.6)", border: `1px solid ${C.line2}`, display: "flex", gap: 8, alignItems: "center" }}>
      <svg width="16" height="12" viewBox="0 0 16 12"><path d="M1 1l6 5-6 5zM8 1l6 5-6 5z" fill={C.ink2} /></svg>
      {rate % 1 === 0 ? rate : rate.toFixed(1)}× speed
    </div>
  );
};
