import type { Metadata } from "next";
import { OperatorView } from "@/components/audit/OperatorView";

export const metadata: Metadata = {
  title: "Operator jobs - Cash2ETH",
  robots: { index: false, follow: false },
};

export default function OperatorPage() {
  return <OperatorView />;
}
