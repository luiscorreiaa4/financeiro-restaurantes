"use client";

import type { FullMe } from "@/lib/api/me-contract";
import { TaxSettingsScreen } from "./tax-settings-form";
import { useTaxScope } from "./use-tax-settings";

export function TaxSettingsPage({ me, today }: { me: FullMe; today: string }) {
  return <TaxSettingsScreen scope={useTaxScope(me)} today={today} />;
}
