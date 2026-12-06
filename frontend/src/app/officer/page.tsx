import type { Metadata } from "next";
import { OfficerApp } from "@/components/owner/OfficerApp";

export const metadata: Metadata = {
  title: "Credit Officer · CredETH",
  robots: { index: false, follow: false },
};

export default function OfficerPage() {
  return <OfficerApp />;
}
