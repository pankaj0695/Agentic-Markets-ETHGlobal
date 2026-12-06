import type { Metadata } from "next";
import { Suspense } from "react";
import { LedgerView } from "@/components/audit/LedgerView";

export const metadata: Metadata = {
  title: "Agent profit and loss · Cash2ETH",
};

type Params = Promise<{ id: string }>;

// `params` is runtime data, so it is read inside a Suspense boundary.
async function Ledger({ params }: { params: Params }) {
  const { id } = await params;
  return <LedgerView agentId={decodeURIComponent(id)} />;
}

export default function AgentLedgerPage({ params }: { params: Params }) {
  return (
    <Suspense fallback={null}>
      <Ledger params={params} />
    </Suspense>
  );
}
