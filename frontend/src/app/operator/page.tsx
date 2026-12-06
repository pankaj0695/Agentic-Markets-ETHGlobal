import type { Metadata } from "next";
import { Suspense } from "react";
import { OperatorView } from "@/components/audit/OperatorView";

export const metadata: Metadata = {
  title: "Operator console · Cash2ETH",
  robots: { index: false, follow: false },
};

// The page reads the clock for its countdowns, so it renders per visit inside a Suspense boundary.
export default function OperatorPage() {
  return (
    <Suspense fallback={null}>
      <OperatorView />
    </Suspense>
  );
}
