import type { Metadata } from "next";
import { AgentsView } from "@/components/audit/AgentsView";

export const metadata: Metadata = {
  title: "Agents and what they earn · CredETH",
};

export default function AgentsPage() {
  return <AgentsView />;
}
