"use client";

import type { FullMe } from "@/lib/api/me-contract";
import { SupportAccessScreen } from "./support-access-screen";
import { useSupportAccessScope } from "./use-support-access";

export function SupportAccessPage({ me }: { me: FullMe }) {
  return <SupportAccessScreen scope={useSupportAccessScope(me)} />;
}
