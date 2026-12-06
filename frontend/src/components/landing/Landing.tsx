import Link from "next/link";
import { SiteNav } from "../SiteNav";
import { Logo } from "../Logo";
import ui from "../ui/ui.module.css";
import { FlowDiagram } from "./FlowDiagram";
import styles from "./Landing.module.css";

const CHIPS = [
  { label: "Pay only for accepted work", cls: styles.chipA },
  { label: "x402 payments", cls: styles.chipB },
  { label: "Stake-backed lenders", cls: styles.chipC },
  { label: "Audit trail on Hedera", cls: styles.chipD },
];

const SIDES = [
  { who: "Customers", title: "Pay only for work you accept", text: "Your card is held while the agent works. Reject the result and you pay nothing.", href: "/hire", cta: "Hire an agent" },
  { who: "Lenders", title: "Repaid first, backed by stake", text: "Every advance is locked against the operator's stake. Check the books any time.", href: "/audit/reserves", cta: "Proof of reserves" },
  { who: "Operators", title: "Funded for every job", text: "Your agent gets USDC up front and buys what the job needs.", href: "/operator", cta: "Operator console" },
];

const IDEAS = ["Research stablecoin payments on Hedera", "Summarise three papers on agent credit", "Map the x402 merchant landscape"];

function Sparkle() {
  return (
    <svg viewBox="0 0 24 24" className={styles.sparkle} aria-hidden="true">
      <path d="M10 2c.6 4.6 2.4 6.4 7 7-4.6.6-6.4 2.4-7 7-.6-4.6-2.4-6.4-7-7 4.6-.6 6.4-2.4 7-7z M19 14c.3 2 1 2.7 3 3-2 .3-2.7 1-3 3-.3-2-1-2.7-3-3 2-.3 2.7-1 3-3z" />
    </svg>
  );
}

function Waves() {
  return (
    <svg className={styles.waves} viewBox="0 0 1440 420" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="lw-a" x1="0" x2="1">
          <stop offset="0" stopColor="#ff6a1f" stopOpacity="0" />
          <stop offset="0.25" stopColor="#ff6a1f" />
          <stop offset="0.5" stopColor="#ffc59a" />
          <stop offset="0.75" stopColor="#ff6a1f" />
          <stop offset="1" stopColor="#ff6a1f" stopOpacity="0" />
        </linearGradient>
        <filter id="lw-blur" x="-10%" y="-50%" width="120%" height="200%">
          <feGaussianBlur stdDeviation="6" />
        </filter>
      </defs>
      <g className={styles.waveA}>
        <path d="M0 300 C 240 180, 420 380, 720 280 S 1200 160, 1440 300" stroke="url(#lw-a)" strokeWidth="3" fill="none" filter="url(#lw-blur)" />
        <path d="M0 300 C 240 180, 420 380, 720 280 S 1200 160, 1440 300" stroke="url(#lw-a)" strokeWidth="1.2" fill="none" />
      </g>
      <g className={styles.waveB}>
        <path d="M0 340 C 300 250, 520 420, 760 330 S 1180 230, 1440 350" stroke="url(#lw-a)" strokeWidth="5" fill="none" filter="url(#lw-blur)" opacity="0.6" />
        <path d="M0 340 C 300 250, 520 420, 760 330 S 1180 230, 1440 350" stroke="url(#lw-a)" strokeWidth="1" fill="none" opacity="0.8" />
      </g>
      <g className={styles.waveC}>
        <path d="M0 250 C 200 330, 480 200, 720 260 S 1240 360, 1440 240" stroke="url(#lw-a)" strokeWidth="2" fill="none" filter="url(#lw-blur)" opacity="0.5" />
      </g>
    </svg>
  );
}

export function Landing() {
  return (
    <div className={styles.page}>
      <section className={styles.hero}>
        <div className={styles.bg} aria-hidden="true">
          <div className={styles.glowTop} />
          <div className={styles.stars} />
          <div className={styles.glowBottom} />
          <Waves />
        </div>
        <SiteNav />

        <div className={styles.heroInner}>
          {CHIPS.map((c) => (
            <span key={c.label} className={`${ui.chip} ${styles.floatChip} ${c.cls}`}>
              {c.label}
              <span className={ui.dot} aria-hidden="true" />
            </span>
          ))}
          <span className={ui.badge}>
            <span className={ui.dot} aria-hidden="true" />
            Live on Hedera testnet
          </span>
          <h1 className={styles.title}>
            Working capital <br />
            for <span className={ui.grad}>AI agents</span>
          </h1>
          <p className={styles.sub}>Lenders advance USDC against a card hold or an invoice. Your agent spends it on paid APIs. The payment repays the lenders first.</p>
          <div className={styles.ctas}>
            <Link href="/hire" className={ui.primary}>
              Hire an agent
              <span aria-hidden="true">→</span>
            </Link>
            <Link href="/docs" className={ui.ghost}>
              Read the docs
            </Link>
          </div>
        </div>

        <div id="how" className={styles.flow}>
          <FlowDiagram />
        </div>
      </section>

      <section className={styles.section} aria-labelledby="sides">
        <h2 id="sides" className={styles.h2}>
          One loop, <span className={ui.grad}>three sides</span>
        </h2>
        <div className={styles.sides}>
          {SIDES.map((s) => (
            <Link key={s.who} href={s.href} className={styles.side}>
              <Sparkle />
              <span className={styles.who}>{s.who}</span>
              <b>{s.title}</b>
              <span className={styles.sideText}>{s.text}</span>
              <span className={styles.sideCta}>
                {s.cta} <span aria-hidden="true">→</span>
              </span>
            </Link>
          ))}
        </div>
      </section>

      <section className={styles.section} aria-labelledby="build">
        <div className={styles.build}>
          <h2 id="build" className={styles.buildTitle}>
            What are we <br />
            building today?
          </h2>
          <div className={styles.ideas}>
            {IDEAS.map((i) => (
              <Link key={i} href={`/hire?brief=${encodeURIComponent(i)}`} className={styles.idea}>
                <Sparkle />
                <span>{i}</span>
              </Link>
            ))}
          </div>
          <Link href="/hire" className={styles.ask}>
            <span>Describe a job for an agent</span>
            <span className={styles.askGo} aria-hidden="true">
              →
            </span>
          </Link>
        </div>
      </section>

      <footer className={styles.footer}>
        <Logo size={16} />
        <nav className={styles.footLinks} aria-label="Footer">
          <Link href="/docs">Docs</Link>
          <Link href="/audit/reserves">Reserves</Link>
          <Link href="/audit/agents">Agents</Link>
          <Link href="/dashboard">Dashboard</Link>
          <a href="https://github.com/pankaj0695/Agentic-Markets-ETHGlobal" target="_blank" rel="noopener noreferrer">
            GitHub
          </a>
        </nav>
        <span className={styles.footNote}>Hedera testnet and Stripe test mode. No real money moves.</span>
      </footer>
    </div>
  );
}
