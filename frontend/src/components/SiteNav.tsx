"use client";

/** The header every CredETH page shares: the wordmark (home), the main pages and the "Hire an agent" button. */
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Logo } from "./Logo";
import ui from "./ui/ui.module.css";
import styles from "./SiteNav.module.css";

export const SITE_NAV: { href: string; label: string }[] = [
  { href: "/#how", label: "How it works" },
  { href: "/audit/agents", label: "Agents" },
  { href: "/audit/reserves", label: "Reserves" },
  { href: "/operator", label: "Operators" },
  { href: "/dashboard", label: "Dashboard" },
  { href: "/docs", label: "Docs" },
];

export function SiteNav() {
  const path = usePathname() ?? "/";
  const [open, setOpen] = useState(false);
  const active = (href: string) => !href.includes("#") && (path === href || path.startsWith(`${href}/`));
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <header className={styles.wrap}>
      <div className={styles.bar}>
        <Logo />
        <nav className={`${styles.links} ${open ? styles.open : ""}`} aria-label="Main">
          {SITE_NAV.map((n) => (
            <Link key={n.href} href={n.href} className={`${styles.link} ${active(n.href) ? styles.active : ""}`} aria-current={active(n.href) ? "page" : undefined} onClick={() => setOpen(false)}>
              {n.label}
            </Link>
          ))}
          <Link href="/hire" className={`${ui.primary} ${styles.menuOnly}`} onClick={() => setOpen(false)}>
            Hire an agent
          </Link>
        </nav>
        <div className={styles.right}>
          <span className={styles.net}>
            <span className={ui.dot} aria-hidden="true" />
            Testnet
          </span>
          <Link href="/hire" className={`${ui.primary} ${ui.small}`}>
            Hire an agent
          </Link>
          <button type="button" className={styles.menu} aria-label="Menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            <span />
            <span />
          </button>
        </div>
      </div>
    </header>
  );
}
