import { C, MONO } from "../theme";

export const BAR = 40;

/** A dark browser window: traffic lights, an address pill, and the page (16:9.6, like the recordings) below. */
export const BrowserFrame: React.FC<{
  url: string;
  width: number;
  x: number;
  y: number;
  label?: string;
  labelColor?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}> = ({ url, width, x, y, label, labelColor = C.accent, style, children }) => {
  const contentH = Math.round(width * 0.6);
  return (
    <div style={{ position: "absolute", left: x, top: y, width, ...style }}>
      {label && (
        <div style={{ position: "absolute", top: -46, left: 4, display: "flex", alignItems: "center", gap: 12, fontFamily: MONO, fontSize: 19, letterSpacing: "0.14em", color: C.ink2, textTransform: "uppercase" }}>
          <span style={{ width: 10, height: 10, borderRadius: 5, background: labelColor, boxShadow: `0 0 14px ${labelColor}` }} />
          {label}
        </div>
      )}
      <div
        style={{
          width,
          borderRadius: 16,
          overflow: "hidden",
          border: `1px solid ${C.line2}`,
          background: "#0b0908",
          boxShadow: "0 40px 120px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,122,46,0.06), 0 0 80px rgba(255,122,46,0.08)",
        }}
      >
        <div style={{ height: BAR, display: "flex", alignItems: "center", padding: "0 16px", gap: 8, background: "#141110", borderBottom: `1px solid ${C.line}` }}>
          {["#ff5f57", "#febc2e", "#28c840"].map((c) => (
            <span key={c} style={{ width: 12, height: 12, borderRadius: 6, background: c, opacity: 0.85 }} />
          ))}
          <div
            style={{
              margin: "0 auto",
              width: Math.min(560, width * 0.5),
              height: 26,
              borderRadius: 13,
              background: "rgba(245,240,234,0.06)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              fontFamily: MONO,
              fontSize: 14,
              color: C.muted,
              whiteSpace: "nowrap",
              overflow: "hidden",
            }}
          >
            <svg width="11" height="13" viewBox="0 0 11 13"><rect x="1" y="5.5" width="9" height="7" rx="1.6" fill="none" stroke={C.muted} strokeWidth="1.3" /><path d="M3 5.5V3.8a2.5 2.5 0 0 1 5 0v1.7" fill="none" stroke={C.muted} strokeWidth="1.3" /></svg>
            {url}
          </div>
          <span style={{ width: 52 }} />
        </div>
        <div style={{ position: "relative", width, height: contentH, overflow: "hidden" }}>{children}</div>
      </div>
    </div>
  );
};
