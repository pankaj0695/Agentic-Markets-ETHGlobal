import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { C, EASE_OUT, MONO, SANS } from "../theme";

export type Share = { label: string; detail: string; usd: number; color: string };

/**
 * Where the captured card payment went, as one bar that fills left to right in waterfall order (lenders first),
 * with a row per share underneath. `at` is the frame it starts.
 */
export const MoneySplit: React.FC<{ total: number; shares: Share[]; at?: number; x: number; y: number; width: number }> = ({ total, shares, at = 0, x, y, width }) => {
  const frame = useCurrentFrame() - at;
  const { fps } = useVideoConfig();
  const inO = interpolate(frame, [0, 14], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: EASE_OUT });
  const count = interpolate(frame, [6, 40], [0, total], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: EASE_OUT });
  return (
    <div style={{ position: "absolute", left: x, top: y, width, opacity: inO, translate: `0 ${(1 - inO) * 20}px`, padding: "30px 34px 26px", borderRadius: 22, background: "rgba(16,12,10,0.9)", border: `1px solid ${C.line2}`, boxShadow: "0 30px 90px rgba(0,0,0,0.6)", fontFamily: SANS }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
        <div style={{ fontFamily: MONO, fontSize: 18, letterSpacing: "0.16em", color: C.accent }}>CARD PAYMENT CAPTURED</div>
        <div style={{ fontSize: 46, fontWeight: 600, color: C.ink, letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums" }}>${count.toFixed(2)}</div>
      </div>
      <div style={{ marginTop: 18, height: 26, borderRadius: 13, background: "rgba(255,255,255,0.05)", overflow: "hidden", display: "flex" }}>
        {shares.map((s, i) => {
          const grow = spring({ frame: frame - 26 - i * 9, fps, config: { damping: 200 } });
          return <div key={s.label} style={{ width: `${(s.usd / total) * 100 * grow}%`, background: s.color, boxShadow: i === 0 ? `0 0 24px ${s.color}88` : undefined, borderRight: "2px solid rgba(6,5,5,0.85)" }} />;
        })}
      </div>
      <div style={{ marginTop: 20, display: "flex", flexDirection: "column", gap: 11 }}>
        {shares.map((s, i) => {
          const o = interpolate(frame, [30 + i * 9, 44 + i * 9], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
          return (
            <div key={s.label} style={{ display: "flex", alignItems: "center", gap: 14, opacity: o, translate: `${(1 - o) * 14}px 0` }}>
              <span style={{ fontFamily: MONO, fontSize: 16, color: C.faint, width: 22 }}>{i + 1}</span>
              <span style={{ width: 12, height: 12, borderRadius: 3, background: s.color }} />
              <span style={{ fontSize: 24, fontWeight: 500, color: C.ink }}>{s.label}</span>
              <span style={{ fontSize: 19, color: C.muted }}>{s.detail}</span>
              <span style={{ marginLeft: "auto", fontFamily: MONO, fontSize: 22, color: C.ink2, fontVariantNumeric: "tabular-nums" }}>${s.usd.toFixed(2)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};
