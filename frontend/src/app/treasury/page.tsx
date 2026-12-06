import type { Metadata } from "next";
import { TreasuryApp } from "@/components/owner/TreasuryApp";

export const metadata: Metadata = {
  title: "Treasury · Cash2ETH",
  robots: { index: false, follow: false },
};

export default function TreasuryPage() {
  return <TreasuryApp />;
}
