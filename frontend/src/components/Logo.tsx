import Link from "next/link";
import styles from "./Logo.module.css";

/** The CredETH shield and wordmark; links home. `size` is the wordmark font size in px. */
export function Logo({ size = 18 }: { size?: number }) {
  return (
    <Link href="/" className={styles.logo} aria-label="CredETH home">
      <span className={styles.mark} style={{ width: size * 1.35, height: size * 1.35 }} aria-hidden="true" />
      <span className={styles.word} style={{ fontSize: size }}>
        Cred<span>ETH</span>
      </span>
    </Link>
  );
}
