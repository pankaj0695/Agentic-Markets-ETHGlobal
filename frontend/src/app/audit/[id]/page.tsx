import type { Metadata } from "next";
import { Suspense } from "react";
import { AuditView } from "@/components/hire/AuditView";

export const metadata: Metadata = {
  title: "Public record of a job · Cash2ETH",
};

type Params = Promise<{ id: string }>;

// `params` is runtime data, so it is read inside a Suspense boundary.
async function AuditRecord({ params }: { params: Params }) {
  const { id } = await params;
  return <AuditView jobId={id} />;
}

export default function AuditPage({ params }: { params: Params }) {
  return (
    <Suspense fallback={null}>
      <AuditRecord params={params} />
    </Suspense>
  );
}
