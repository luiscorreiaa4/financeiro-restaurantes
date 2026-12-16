"use client";

import { useParams } from "next/navigation";
import { AccountDetailScreen } from "@/features/internal/account-detail-screen";

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return <AccountDetailScreen id={id} />;
}
