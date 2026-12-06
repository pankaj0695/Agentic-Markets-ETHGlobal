import { AbsoluteFill, useCurrentFrame } from "remotion";
import { C } from "../theme";

/** The site's dark canvas: two slow-drifting warm glows and a faint grid that fades out toward the edges. */
export const Background: React.FC<{ intensity?: number }> = ({ intensity = 1 }) => {
  const frame = useCurrentFrame();
  const t = frame / 30;
  const ax = 22 + Math.sin(t * 0.21) * 6;
  const ay = 8 + Math.cos(t * 0.17) * 5;
  const bx = 82 + Math.cos(t * 0.13) * 6;
  const by = 92 + Math.sin(t * 0.19) * 5;
  return (
    <AbsoluteFill style={{ backgroundColor: C.bg }}>
      <AbsoluteFill
        style={{
          background: `radial-gradient(900px 620px at ${ax}% ${ay}%, rgba(255,122,46,${0.16 * intensity}), transparent 70%), radial-gradient(800px 560px at ${bx}% ${by}%, rgba(255,122,46,${0.09 * intensity}), transparent 70%)`,
        }}
      />
      <AbsoluteFill
        style={{
          backgroundImage: `linear-gradient(${C.line} 1px, transparent 1px), linear-gradient(90deg, ${C.line} 1px, transparent 1px)`,
          backgroundSize: "64px 64px",
          opacity: 0.35,
          maskImage: "radial-gradient(ellipse 70% 60% at 50% 45%, black 20%, transparent 80%)",
          WebkitMaskImage: "radial-gradient(ellipse 70% 60% at 50% 45%, black 20%, transparent 80%)",
        }}
      />
    </AbsoluteFill>
  );
};
