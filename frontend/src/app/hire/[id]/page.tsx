import type { Metadata } from "next";
import { Suspense } from "react";
import { JobStatus } from "@/components/hire/JobStatus";

export const metadata: Metadata = {
  title: "Your job · Cash2ETH",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

type Params = Promise<{ id: string }>;
type Search = Promise<{ token?: string | string[] }>;

// `params` and `searchParams` are runtime data, so they are read inside a Suspense boundary.
async function Job({ params, searchParams }: { params: Params; searchParams: Search }) {
  const { id } = await params;
  const { token } = await searchParams;
  return <JobStatus jobId={id} token={typeof token === "string" && token ? token : undefined} />;
}

export default function JobPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  return (
    <Suspense fallback={null}>
      <Job params={params} searchParams={searchParams} />
    </Suspense>
  );
}
