"use client";

import type { AccountantItem } from "@app/core/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { tenantKey } from "@/lib/query/keys";
import { AccountantInviteDialog, PayrollNotice } from "./accountant-invite-dialog";
import { ACCOUNTANT_STATUS_LABELS, accountantError, formatInstantDate } from "./accountant-labels";
import type { AccountantsScope } from "./use-accountants";

type Changing = { item: AccountantItem; to: "revoke" | "reactivate" };

/** Contador da empresa (RF36): convite com aviso de folha, revogação e reativação. */
export function AccountantsSection({ scope }: { scope: AccountantsScope }) {
  const queryClient = useQueryClient();
  const [inviting, setInviting] = useState(false);
  const [changing, setChanging] = useState<Changing | null>(null);
  const key = tenantKey(scope.ctx, "settings", "accountants");
  const accountants = useQuery({ queryKey: key, queryFn: () => scope.api.list() });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });

  return (
    <section aria-labelledby="accountants-title" className="flex flex-col gap-4 border-t pt-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="accountants-title" className="text-lg font-semibold">
          Contador
        </h2>
        {scope.canManage && <Button onClick={() => setInviting(true)}>Convidar contador</Button>}
      </header>

      {/* Sem role="status": a página já tem o da lista de colaboradores logo acima. */}
      {accountants.isPending && (
        <p aria-busy="true" className="text-sm text-muted-foreground">
          Carregando…
        </p>
      )}
      {accountants.isError && <p role="alert">Não foi possível carregar o contador.</p>}
      {accountants.data?.length === 0 && (
        <p className="text-sm text-muted-foreground">
          Nenhum contador com acesso. Convide o seu para consultar e exportar os lançamentos.
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {(accountants.data ?? []).map((item) => (
          <li
            key={item.membershipId}
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
          >
            <div className="flex min-w-0 flex-col gap-1 text-sm text-muted-foreground">
              <span className="text-base font-medium text-foreground">{item.name}</span>
              {item.email !== null && <span className="break-all">{item.email}</span>}
              <span className="break-words">
                {`Escritório: ${item.office ?? "—"} · CRC: ${item.crc ?? "—"}`}
              </span>
              <span>{`Convidado em ${formatInstantDate(item.invitedAt)}`}</span>
              <span>{`Aviso de folha: ${formatInstantDate(item.payrollNoticeAcceptedAt)}`}</span>
              <Badge variant={item.status === "active" ? "secondary" : "outline"} className="w-fit">
                {ACCOUNTANT_STATUS_LABELS[item.status]}
              </Badge>
            </div>
            {scope.canManage &&
              (item.status === "deactivated" ? (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Reativar ${item.name}`}
                  onClick={() => setChanging({ item, to: "reactivate" })}
                >
                  Reativar
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Revogar acesso de ${item.name}`}
                  onClick={() => setChanging({ item, to: "revoke" })}
                >
                  Revogar acesso
                </Button>
              ))}
          </li>
        ))}
      </ul>

      {inviting && (
        <AccountantInviteDialog
          onClose={() => setInviting(false)}
          onInvite={async (body) => {
            await scope.api.invite(body);
            await refresh();
          }}
        />
      )}
      {changing !== null && (
        <ChangeAccessDialog
          changing={changing}
          onClose={() => setChanging(null)}
          onConfirm={async () => {
            const id = changing.item.membershipId;
            if (changing.to === "revoke") await scope.api.revoke(id);
            else await scope.api.reactivate(id, { acceptedPayrollNotice: true });
            await refresh();
          }}
        />
      )}
    </section>
  );
}

/** Revogar pede confirmação; reativar pede o aviso de folha de novo (DD-51). */
function ChangeAccessDialog({
  changing,
  onClose,
  onConfirm,
}: {
  changing: Changing;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const revoking = changing.to === "revoke";
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const lock = useRef(false);

  async function confirm() {
    if (lock.current || (!revoking && !accepted)) return;
    lock.current = true;
    setSending(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(accountantError(e));
    } finally {
      lock.current = false;
      setSending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {revoking ? "Revogar o acesso de" : "Reativar"} {changing.item.name}?
          </DialogTitle>
          <DialogDescription>
            {revoking
              ? "O contador deixa de ver os dados desta empresa na hora."
              : "O contador volta a consultar e exportar os dados desta empresa."}
          </DialogDescription>
        </DialogHeader>
        {!revoking && <PayrollNotice accepted={accepted} onChange={setAccepted} />}
        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={confirm} disabled={sending || (!revoking && !accepted)}>
            {revoking ? "Revogar acesso" : "Reativar acesso"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
