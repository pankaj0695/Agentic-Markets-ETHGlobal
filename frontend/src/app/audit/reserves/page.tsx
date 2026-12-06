import type { Metadata } from "next";
import { ReservesView } from "@/components/audit/ReservesView";

export const metadata: Metadata = {
  title: "Proof of reserves · CredETH",
};

export default function ReservesPage() {
  return <ReservesView />;
}
