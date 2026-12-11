"use client";

import { useSearchParams } from "next/navigation";
import type { FullMe } from "@/lib/api/me-contract";
import { useAccountantsScope } from "../accountants/use-accountants";
import { MembersScreen } from "./members-screen";
import { useMembersScope } from "./use-members";

export function MembersPage({ me, whatsappNumber }: { me: FullMe; whatsappNumber?: string }) {
  const startNew = useSearchParams().get("novo") === "1";
  const accountants = useAccountantsScope(me);
  return (
    <MembersScreen
      scope={useMembersScope(me)}
      accountants={me.context.allowedActions.includes("user:view") ? accountants : undefined}
      whatsappNumber={whatsappNumber}
      startNew={startNew}
    />
  );
}
