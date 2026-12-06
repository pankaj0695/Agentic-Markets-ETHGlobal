"use client";

/**
 * The hero diagram: one job's money moving through Cash2ETH, step by step. Packets travel the paths that carry money
 * in the current step; the caption below says what happens. It plays on its own, holds while the pointer is on it,
 * and switches between a card hold and a signed invoice as the receivable.
 */
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { usePrefersReducedMotion } from "@/lib/useInView";
import { CORE, EDGES, NODES, NODE_POS, STEPS, STEP_MS, VIEW, type EdgeId, type Mode, type NodeId } from "./flow";
import ui from "../ui/ui.module.css";
import styles from "./FlowDiagram.module.css";

/** Where each path's tag sits (near the path's middle). */
const TAG_POS: Record<EdgeId, { x: number; y: number }> = {
  payer: { x: 322, y: 262 },
  lenders: { x: 560, y: 170 },
  agent: { x: 678, y: 262 },
  apis: { x: 930, y: 404 },
  deliver: { x: 500, y: 470 },
  backstop: { x: 300, y: 384 },
};

const ICON: Record<NodeId, ReactNode> = {
  payer: <path d="M3 7h18v10H3z M3 10.5h18 M7 14.5h4" />,
  lenders: <path d="M12 3l8 4-8 4-8-4 8-4z M4 12l8 4 8-4 M4 16.5l8 4 8-4" />,
  agent: <path d="M8 9h8v8H8z M12 5v4 M10.5 13h.01 M13.5 13h.01 M5 13h3 M16 13h3 M12 5a1 1 0 1 0 0-.01" />,
  apis: <path d="M9 7V3 M15 7V3 M7 7h10v4a5 5 0 0 1-10 0z M12 16v5" />,
  backstop: <path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z M9 12l2 2 4-4" />,
};

const pct = (v: number, of: number) => `${(v / of) * 100}%`;

/** One packet's trip along a path, and when each of a path's three packets sets off. */
const PACKET_S = 1.1;
const PACKET_DELAYS = [0, PACKET_S / 3, (2 * PACKET_S) / 3];

/** Where to go from each flow: a person hires an agent; an invoice is run by agents, so you follow it. */
const NEXT: Record<Mode, { href: string; label: string }> = {
  card: { href: "/hire", label: "Hire an agent with a card hold" },
  invoice: { href: "/dashboard", label: "Follow an invoice on the dashboard" },
};

export function FlowDiagram() {
  const reduce = usePrefersReducedMotion();
  const [mode, setMode] = useState<Mode>("card");
  const [step, setStep] = useState(0);
  const [hold, setHold] = useState(false);
  const steps = STEPS[mode];
  const s = steps[step];
  const playing = !reduce && !hold;

  useEffect(() => {
    if (!playing) return;
    const t = setTimeout(() => setStep((n) => (n + 1) % steps.length), STEP_MS);
    return () => clearTimeout(t);
  }, [playing, step, steps.length]);

  const pick = (m: Mode) => {
    setMode(m);
    setStep(0);
  };

  const flowing = new Map(s.flows.map((f) => [f.edge, f.reverse ?? false]));
  const lit = new Set(s.nodes);

  return (
    <div className={styles.wrap} onPointerEnter={() => setHold(true)} onPointerLeave={() => setHold(false)} onFocus={() => setHold(true)} onBlur={() => setHold(false)}>
      <div className={styles.modes} role="group" aria-label="What backs the loan">
        {(["card", "invoice"] as const).map((m) => (
          <button key={m} type="button" className={`${styles.mode} ${mode === m ? styles.modeOn : ""}`} aria-pressed={mode === m} onClick={() => pick(m)}>
            {m === "card" ? "Card hold" : "Invoice"}
          </button>
        ))}
      </div>

      <div className={styles.stage} data-testid="flow-stage">
        <svg className={styles.svg} viewBox={`0 0 ${VIEW.w} ${VIEW.h}`} aria-hidden="true">
          {(Object.keys(EDGES) as EdgeId[]).map((id) => (
            <path key={id} d={EDGES[id]} className={styles.rail} />
          ))}
        </svg>
        {/* A fresh SVG per step: its animation clock starts at zero, so every packet sets off from the start of its path. */}
        <svg key={`${mode}-${step}`} className={styles.svg} viewBox={`0 0 ${VIEW.w} ${VIEW.h}`} aria-hidden="true">
          <defs>
            <linearGradient id="fd-line" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="1000" y2="560">
              <stop offset="0" stopColor="#ff6a1f" />
              <stop offset="1" stopColor="#ffd0ac" />
            </linearGradient>
            <linearGradient id="fd-line-red" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="1000" y2="560">
              <stop offset="0" stopColor="#ff4b2b" />
              <stop offset="1" stopColor="#ff9a6b" />
            </linearGradient>
            <radialGradient id="fd-pkt">
              <stop offset="0" stopColor="#fff4ea" />
              <stop offset="0.45" stopColor="#ffa25e" />
              <stop offset="1" stopColor="#ff6a1f" stopOpacity="0" />
            </radialGradient>
            <filter id="fd-glow" filterUnits="userSpaceOnUse" x="0" y="0" width="1000" height="560">
              <feGaussianBlur stdDeviation="4" />
            </filter>
          </defs>
          {[...flowing.entries()].map(([id, reverse]) => {
            const stroke = s.failsafe ? "url(#fd-line-red)" : "url(#fd-line)";
            return (
              <g key={id}>
                <path id={`fd-${id}`} d={EDGES[id]} pathLength={1} className={`${styles.glowLine} ${reverse ? styles.drawReverse : ""}`} stroke={stroke} filter="url(#fd-glow)" />
                <path d={EDGES[id]} className={`${styles.live} ${reverse ? styles.liveReverse : ""}`} stroke={stroke} />
                {!reduce &&
                  PACKET_DELAYS.map((delay) => (
                    <circle key={delay} r="7" fill="url(#fd-pkt)" opacity="0">
                      <animateMotion dur={`${PACKET_S}s`} begin={`${delay}s`} repeatCount="indefinite" keyPoints={reverse ? "1;0" : "0;1"} keyTimes="0;1" calcMode="spline" keySplines="0.45 0 0.55 1">
                        <mpath href={`#fd-${id}`} />
                      </animateMotion>
                      <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.82;1" dur={`${PACKET_S}s`} begin={`${delay}s`} repeatCount="indefinite" />
                    </circle>
                  ))}
              </g>
            );
          })}
        </svg>

        <div className={styles.core} style={{ left: pct(CORE.x, VIEW.w), top: pct(CORE.y, VIEW.h) }}>
          <div className={styles.orb}>
            <span className={styles.ring} />
            <span className={`${styles.ring} ${styles.ring2}`} />
            <span className={styles.ball} />
          </div>
          <span className={styles.coreName}>Cash2ETH</span>
          <span key={`${mode}-${step}`} className={styles.hcs}>
            <span className={styles.hcsDot} />
            Logged on Hedera
          </span>
        </div>

        {(Object.keys(NODE_POS) as NodeId[]).map((id) => (
          <div
            key={id}
            className={`${styles.node} ${lit.has(id) ? (s.failsafe ? styles.nodeRed : styles.nodeOn) : ""}`}
            style={{ left: pct(NODE_POS[id].x, VIEW.w), top: pct(NODE_POS[id].y, VIEW.h) }}
            data-testid={`node-${id}`}
          >
            <svg className={styles.icon} viewBox="0 0 24 24" aria-hidden="true">
              {ICON[id]}
            </svg>
            <span className={styles.nodeText}>
              <b>{NODES[mode][id].title}</b>
              <small>{NODES[mode][id].sub}</small>
            </span>
          </div>
        ))}

        {s.flows.slice(0, 1).map((f) => (
          <span key={`${mode}-${step}-tag`} className={`${styles.tag} ${s.failsafe ? styles.tagRed : ""}`} style={{ left: pct(TAG_POS[f.edge].x, VIEW.w), top: pct(TAG_POS[f.edge].y, VIEW.h) }}>
            {s.tag}
          </span>
        ))}
      </div>

      <div className={styles.caption} aria-live="polite">
        <span key={`n-${mode}-${step}`} className={styles.num}>
          {String(step + 1).padStart(2, "0")}
        </span>
        <div key={`${mode}-${step}`} className={styles.captionText}>
          <b>{s.title}</b>
          <span>{s.detail}</span>
        </div>
      </div>
      <div className={styles.steps}>
        {steps.map((st, i) => (
          <button key={st.title} type="button" className={`${styles.seg} ${i < step ? styles.segDone : ""} ${i === step ? styles.segOn : ""}`} aria-label={`Step ${i + 1}: ${st.title}`} aria-current={i === step ? "step" : undefined} onClick={() => setStep(i)}>
            <span className={styles.segFill} style={i === step ? { animationDuration: `${STEP_MS}ms`, animationPlayState: playing ? "running" : "paused" } : undefined} />
          </button>
        ))}
      </div>
      <div className={styles.next}>
        <Link href={NEXT[mode].href} className={`${ui.ghost} ${ui.small}`}>
          {NEXT[mode].label}
          <span aria-hidden="true">→</span>
        </Link>
      </div>
    </div>
  );
}
