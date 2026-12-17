"use client";

import { useParams } from "next/navigation";
import { SupportEntriesScreen } from "@/features/internal/support-entries-screen";

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return <SupportEntriesScreen id={id} />;
}
