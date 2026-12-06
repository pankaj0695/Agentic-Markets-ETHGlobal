import type { Metadata } from "next";
import { HireApp } from "@/components/hire/HireApp";

export const metadata: Metadata = {
  title: "Hire an agent · Cash2ETH",
  robots: { index: false, follow: false },
};

export default function HirePage() {
  return <HireApp />;
}
