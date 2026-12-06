import Link from "next/link";
import styles from "./Logo.module.css";

/** The Cash2ETH wordmark with its ember mark; links home. `size` is the wordmark font size in px. */
export function Logo({ size = 18 }: { size?: number }) {
  return (
    <Link href="/" className={styles.logo} aria-label="Cash2ETH home">
      <span className={styles.mark} style={{ width: size * 1.15, height: size * 1.15 }} aria-hidden="true" />
      <span className={styles.word} style={{ fontSize: size }}>
        Cash<span>2</span>ETH
      </span>
    </Link>
  );
}
