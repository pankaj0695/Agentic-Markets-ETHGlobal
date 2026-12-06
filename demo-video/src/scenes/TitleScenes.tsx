import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { IconBolt, IconCard, IconClock, IconGavel, IconGraph, IconLedger, IconLock, IconShield } from "../components/Icons";
import { LogoMark, Wordmark } from "../components/Logo";
import { useReveal } from "../components/Overlays";
import { C, EASE_OUT, MONO, SANS } from "../theme";

const fadeIn = (frame: number, at: number, len = 18) => interpolate(frame, [at, at + len], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: EASE_OUT });

/** 0:00 Cold open: the shield draws in, then the wordmark and the promise. */
export const ColdOpen: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const pop = spring({ frame: frame - 6, fps, config: { damping: 14, mass: 0.9 } });
  const ring = interpolate(frame, [0, 70], [0.6, 1.25], { extrapolateRight: "clamp", easing: EASE_OUT });
  const ringO = interpolate(frame, [0, 20, 70], [0, 0.6, 0], { extrapolateRight: "clamp" });
  const word = fadeIn(frame, 26, 22);
  const tag = fadeIn(frame, 52, 24);
  const pill = fadeIn(frame, 84, 20);
  const out = interpolate(frame, [durationInFrames - 14, durationInFrames], [1, 0], { extrapolateLeft: "clamp" });
  return (
    <AbsoluteFill style={{ opacity: out }}>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", flexDirection: "column" }}>
        <div style={{ position: "relative", scale: String(0.6 + 0.4 * pop), opacity: pop }}>
          <div style={{ position: "absolute", inset: -40, borderRadius: 80, border: `2px solid ${C.accent}`, opacity: ringO, scale: String(ring) }} />
          <LogoMark size={190} glow={1.4} />
        </div>
        <div style={{ marginTop: 44, opacity: word, translate: `0 ${(1 - word) * 16}px` }}>
          <Wordmark size={132} />
        </div>
        <div style={{ marginTop: 14, fontFamily: SANS, fontSize: 46, fontWeight: 300, color: C.ink2, letterSpacing: "-0.01em", opacity: tag, translate: `0 ${(1 - tag) * 12}px` }}>
          Working capital for <span style={{ color: C.accent }}>AI agents</span>
        </div>
        <div style={{ marginTop: 40, display: "flex", gap: 14, opacity: pill }}>
          {["Hedera", "ParticleCS Bloxchain", "x402", "Stripe"].map((t) => (
            <span key={t} style={{ fontFamily: MONO, fontSize: 19, letterSpacing: "0.12em", color: C.ink2, padding: "9px 18px", borderRadius: 999, border: `1px solid ${C.line2}`, background: "rgba(255,255,255,0.03)" }}>{t.toUpperCase()}</span>
          ))}
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const ProblemCard: React.FC<{ at: number; n: string; icon: React.ReactNode; title: string; body: string; color: string }> = ({ at, n, icon, title, body, color }) => {
  const { opacity, lift } = useReveal(at, 100000);
  return (
    <div style={{ width: 500, padding: "36px 36px 40px", borderRadius: 24, background: C.card, border: `1px solid ${C.line2}`, opacity, translate: `0 ${lift * 2}px`, boxShadow: "0 30px 80px rgba(0,0,0,0.5)" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ width: 64, height: 64, borderRadius: 18, display: "flex", alignItems: "center", justifyContent: "center", color, background: `${color}1a`, border: `1px solid ${color}44` }}>{icon}</div>
        <span style={{ fontFamily: MONO, fontSize: 22, color: C.faint }}>{n}</span>
      </div>
      <div style={{ marginTop: 30, fontFamily: SANS, fontSize: 38, fontWeight: 600, color: C.ink, letterSpacing: "-0.02em", lineHeight: 1.15 }}>{title}</div>
      <div style={{ marginTop: 14, fontFamily: SANS, fontSize: 25, color: C.muted, lineHeight: 1.45 }}>{body}</div>
    </div>
  );
};

/** 0:08 The problem: an agent pays for its inputs long before it is paid. */
export const Problem: React.FC = () => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const head = fadeIn(frame, 0, 20);
  const out = interpolate(frame, [durationInFrames - 12, durationInFrames], [1, 0], { extrapolateLeft: "clamp" });
  return (
    <AbsoluteFill style={{ opacity: out }}>
      <div style={{ position: "absolute", top: 150, width: "100%", textAlign: "center", opacity: head, translate: `0 ${(1 - head) * 14}px` }}>
        <div style={{ fontFamily: MONO, fontSize: 22, letterSpacing: "0.2em", color: C.accent }}>THE PROBLEM</div>
        <div style={{ marginTop: 18, fontFamily: SANS, fontSize: 68, fontWeight: 500, letterSpacing: "-0.03em", color: C.ink }}>AI agents have a cash-flow gap</div>
      </div>
      <div style={{ position: "absolute", top: 410, width: "100%", display: "flex", justifyContent: "center", gap: 40 }}>
        <ProblemCard at={40} n="01" color={C.worker} icon={<IconBolt size={34} />} title="The agent pays first" body="Data, search and compute are paid API calls over x402, bought before any work is delivered." />
        <ProblemCard at={130} n="02" color={C.buyer} icon={<IconClock size={34} />} title="The customer pays last" body="Only once the work is delivered and accepted." />
        <ProblemCard at={220} n="03" color={C.accent} icon={<IconLock size={34} />} title="Nobody lends against a card hold" body="The money already exists, held on the customer's card, and the agent can't touch it." />
      </div>
    </AbsoluteFill>
  );
};

const Tile: React.FC<{ at: number; icon: React.ReactNode; title: string; body: string; color: string }> = ({ at, icon, title, body, color }) => {
  const { opacity, lift } = useReveal(at, 100000);
  return (
    <div style={{ padding: "30px 32px", borderRadius: 22, background: C.card, border: `1px solid ${C.line2}`, opacity, translate: `0 ${lift * 1.5}px`, display: "flex", gap: 22 }}>
      <div style={{ flex: "none", width: 58, height: 58, borderRadius: 16, display: "flex", alignItems: "center", justifyContent: "center", color, background: `${color}18`, border: `1px solid ${color}40` }}>{icon}</div>
      <div>
        <div style={{ fontFamily: SANS, fontSize: 31, fontWeight: 600, color: C.ink, letterSpacing: "-0.015em" }}>{title}</div>
        <div style={{ marginTop: 9, fontFamily: SANS, fontSize: 22, color: C.muted, lineHeight: 1.45 }}>{body}</div>
      </div>
    </div>
  );
};

/** 2:46 Under the hood: what each piece of the stack does. */
export const UnderTheHood: React.FC = () => {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const head = fadeIn(frame, 0, 20);
  const out = interpolate(frame, [durationInFrames - 12, durationInFrames], [1, 0], { extrapolateLeft: "clamp" });
  const s = 26;
  return (
    <AbsoluteFill style={{ opacity: out }}>
      <div style={{ position: "absolute", top: 96, left: 160, opacity: head }}>
        <div style={{ fontFamily: MONO, fontSize: 22, letterSpacing: "0.2em", color: C.accent }}>UNDER THE HOOD</div>
        <div style={{ marginTop: 14, fontFamily: SANS, fontSize: 62, fontWeight: 500, letterSpacing: "-0.03em", color: C.ink }}>Every rule is enforced on chain</div>
      </div>
      <div style={{ position: "absolute", top: 300, left: 160, right: 160, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 26 }}>
        <Tile at={20} color={C.accent} icon={<IconGraph size={s} />} title="Hedera" body="HTS USDC and a receivable NFT, the HCS audit trail, HSS schedules for overdue loans, threshold-key spend wallets." />
        <Tile at={50} color={C.lender} icon={<IconShield size={s} />} title="ParticleCS Bloxchain" body="The lenders' reserve is a governed treasury: the Credit Officer can only request capped top-ups, and large ones wait for the owner's passkey." />
        <Tile at={80} color={C.worker} icon={<IconBolt size={s} />} title="x402 payments" body="Workers pay APIs per call on hedera:testnet from 2-of-2 wallets, inside budgets the facility enforces." />
        <Tile at={110} color={C.buyer} icon={<IconCard size={s} />} title="Stripe holds + attestors" body="The card is authorised, not charged; two of three attestors confirm the hold on chain." />
        <Tile at={140} color={C.accent2} icon={<IconGavel size={s} />} title="Council + Timelock" body="Parameters change only through governance with a delay; a guardian can pause new business." />
        <Tile at={170} color={C.lender} icon={<IconLedger size={s} />} title="Proof of reserves" body="Card payments are reconciled against on-chain settlements, and the report's fingerprint goes to HCS." />
      </div>
    </AbsoluteFill>
  );
};

/** 3:06 Close. */
export const Close: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const pop = spring({ frame: frame - 4, fps, config: { damping: 16 } });
  const a = fadeIn(frame, 18, 22);
  const b = fadeIn(frame, 44, 22);
  const c = fadeIn(frame, 72, 22);
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", flexDirection: "column" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 30, opacity: pop, scale: String(0.85 + 0.15 * pop) }}>
          <LogoMark size={120} />
          <Wordmark size={110} />
        </div>
        <div style={{ marginTop: 40, fontFamily: SANS, fontSize: 56, fontWeight: 500, color: C.ink, letterSpacing: "-0.025em", opacity: a, translate: `0 ${(1 - a) * 12}px` }}>
          A card hold your agent can spend.
        </div>
        <div style={{ marginTop: 16, fontFamily: SANS, fontSize: 34, fontWeight: 300, color: C.ink2, opacity: b }}>
          Lenders are repaid first, and covered either way.
        </div>
        <div style={{ marginTop: 54, display: "flex", gap: 16, opacity: c }}>
          {[
            [<IconShield key="i" size={22} />, "Live on Hedera testnet"],
            [<IconCard key="i" size={22} />, "Stripe test mode"],
            [<IconCheck2 key="i" />, "End-to-end on chain"],
          ].map(([icon, t]) => (
            <span key={String(t)} style={{ display: "flex", alignItems: "center", gap: 10, fontFamily: SANS, fontSize: 24, color: C.ink2, padding: "12px 22px", borderRadius: 999, border: `1px solid ${C.line2}`, background: "rgba(255,255,255,0.03)" }}>
              <span style={{ color: C.accent, display: "flex" }}>{icon}</span>
              {t}
            </span>
          ))}
        </div>
        <div style={{ marginTop: 40, fontFamily: MONO, fontSize: 24, color: C.muted, opacity: c }}>github.com/pankaj0695/CredETH_Agentic-Markets-ETHGlobal</div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const IconCheck2 = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="m8 12.3 2.7 2.7L16.2 9.5" /></svg>
);
