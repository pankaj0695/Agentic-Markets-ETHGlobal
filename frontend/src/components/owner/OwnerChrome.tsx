import Link from "next/link";
import type { ReactNode } from "react";
import { SiteNav } from "../SiteNav";
import styles from "./Owner.module.css";

const TABS = [
  { id: "treasury", href: "/treasury", label: "Treasury" },
  { id: "officer", href: "/officer", label: "Credit Officer" },
] as const;

/** Frame of the Cash2ETH owner pages: the site nav, then a switch between the treasury and the Credit Officer. */
export function OwnerChrome({ active, children }: { active: "treasury" | "officer"; children: ReactNode }) {
  return (
    <div className={styles.app}>
      <SiteNav />
      <main className={styles.main}>
        <nav className={styles.nav} aria-label="Owner">
          {TABS.map((t) => (
            <Link key={t.id} href={t.href} className={`${styles.navLink} ${active === t.id ? styles.navActive : ""}`} aria-current={active === t.id ? "page" : undefined}>
              {t.label}
            </Link>
          ))}
        </nav>
        {children}
      </main>
    </div>
  );
}
