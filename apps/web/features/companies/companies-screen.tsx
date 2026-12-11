"use client";

import { formatCnpj } from "@app/core";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { browserApi } from "@/lib/api/browser-client";
import type { ApiClient } from "@/lib/api/client";
import { contextHeaderOf, type FullMe } from "@/lib/api/me-contract";
import { filterCompanies } from "./filter-companies";

const ROLE_LABELS: Record<FullMe["companies"][number]["role"], string> = {
  owner: "Dono",
  manager: "Gerente",
  staff: "Lançador",
  accountant: "Contador",
};

const noBody = z.undefined();

/**
 * Empresas do usuário (RF36): a lista vem do `/api/me`, a busca é no navegador. "Entrar" troca o
 * contexto pela mesma rota do seletor e vai para o início.
 */
export function CompaniesScreen({ me, api }: { me: FullMe; api?: ApiClient }) {
  const client = useMemo(() => api ?? browserApi(() => contextHeaderOf(me)), [api, me]);
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [posting, setPosting] = useState(false);
  const [switching, startSwitch] = useTransition();
  const [failed, setFailed] = useState(false);
  const busy = posting || switching;
  const companies = filterCompanies(me.companies, search);

  async function enter(tenantId: string, unitId: string) {
    setPosting(true);
    setFailed(false);
    try {
      await client.post("/api/context", { tenantId, unitId }, noBody);
    } catch {
      setFailed(true);
      setPosting(false);
      return;
    }
    startSwitch(() => {
      router.refresh();
      router.replace("/");
    });
    setPosting(false);
  }

  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">Empresas</h1>
      <Input
        type="search"
        aria-label="Buscar por nome ou CNPJ"
        placeholder="Nome ou CNPJ"
        className="max-w-xs"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          Não foi possível entrar. Tente de novo.
        </p>
      )}
      {companies.length === 0 && <p role="status">Nenhuma empresa encontrada.</p>}
      <ul className="flex flex-col gap-2">
        {companies.map((company) => (
          <li
            key={company.tenantId}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
          >
            <div className="flex min-w-0 flex-col gap-1 text-sm text-muted-foreground">
              <span className="break-words text-base font-medium text-foreground">
                {company.name}
              </span>
              <span>
                {company.cnpj === null ? "CNPJ não informado" : `CNPJ ${formatCnpj(company.cnpj)}`}
              </span>
              <span>{ROLE_LABELS[company.role]}</span>
              {company.accountStatus === "canceled" && (
                <Badge variant="outline" className="w-fit">
                  Cancelada
                </Badge>
              )}
            </div>
            <Button
              variant="outline"
              disabled={busy}
              aria-label={`Entrar em ${company.name}`}
              onClick={() => void enter(company.tenantId, company.startUnitId)}
            >
              Entrar
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
