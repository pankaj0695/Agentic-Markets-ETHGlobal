import type { Metadata } from "next";
import { AgentsView } from "@/components/audit/AgentsView";

export const metadata: Metadata = {
  title: "Agents and what they earn - Cash2ETH",
};

export default function AgentsPage() {
  return <AgentsView />;
}
