import type { Metadata } from "next";
import { ReservesView } from "@/components/audit/ReservesView";

export const metadata: Metadata = {
  title: "Proof of reserves · Cash2ETH",
};

export default function ReservesPage() {
  return <ReservesView />;
}
