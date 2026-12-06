import { Img, staticFile } from "remotion";
import { C, SANS } from "../theme";

/** The shield mark on its warm disc, with the CredETH wordmark beside it. */
export const LogoMark: React.FC<{ size: number; glow?: number }> = ({ size, glow = 1 }) => (
  <div
    style={{
      width: size,
      height: size,
      borderRadius: size * 0.24,
      background: "radial-gradient(90% 90% at 50% 0%, #6a250c, #0b0706)",
      border: `1px solid rgba(255,122,46,${0.35 * glow})`,
      boxShadow: `0 0 ${size * 0.6}px rgba(255,122,46,${0.35 * glow}), inset 0 1px 0 rgba(255,255,255,0.08)`,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
    }}
  >
    <Img src={staticFile("credeth-logo-white.png")} style={{ width: size * 0.62, height: size * 0.62 }} />
  </div>
);

export const Wordmark: React.FC<{ size: number }> = ({ size }) => (
  <span style={{ fontFamily: SANS, fontSize: size, fontWeight: 500, letterSpacing: "-0.03em", color: C.ink }}>
    Cred<span style={{ color: C.accent }}>ETH</span>
  </span>
);
