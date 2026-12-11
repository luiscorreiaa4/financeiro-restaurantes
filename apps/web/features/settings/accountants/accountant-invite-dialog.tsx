"use client";

import { type AccountantInviteBody, accountantInviteBodySchema } from "@app/core/contracts";
import { type FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { accountantError, PAYROLL_NOTICE, PAYROLL_NOTICE_CHECKBOX } from "./accountant-labels";

/** Aviso de folha com a caixa obrigatória; vale no convite e na reativação (DD-51). */
export function PayrollNotice({
  accepted,
  onChange,
}: {
  accepted: boolean;
  onChange: (accepted: boolean) => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
      <p>{PAYROLL_NOTICE}</p>
      <label className="flex items-center gap-2 font-medium">
        <input type="checkbox" checked={accepted} onChange={(e) => onChange(e.target.checked)} />
        {PAYROLL_NOTICE_CHECKBOX}
      </label>
    </div>
  );
}

/** Convite do contador (RF36.CA03). Monte só quando for abrir: o estado nasce vazio a cada vez. */
export function AccountantInviteDialog({
  onClose,
  onInvite,
}: {
  onClose: () => void;
  onInvite: (body: AccountantInviteBody) => Promise<unknown>;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const lock = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!accepted || lock.current) return;
    const body = accountantInviteBodySchema.safeParse({
      name: name.trim(),
      email,
      acceptedPayrollNotice: accepted,
    });
    if (!body.success) {
      const field = body.error.issues[0]?.path[0];
      setError(field === "email" ? "Informe um e-mail válido." : "Informe o nome do contador.");
      return;
    }
    lock.current = true;
    setSending(true);
    setError(null);
    try {
      await onInvite(body.data);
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
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Convidar contador</DialogTitle>
          <DialogDescription>
            O contador entra com este e-mail, consulta e exporta. Ele não lança nem edita.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
          <div className="flex flex-col gap-1">
            <Label htmlFor="accountant-name">Nome do contador</Label>
            <Input id="accountant-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="accountant-email">E-mail do contador</Label>
            <Input
              id="accountant-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <PayrollNotice accepted={accepted} onChange={setAccepted} />
          {error !== null && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancelar
            </Button>
            <Button type="submit" disabled={!accepted || sending}>
              Enviar convite
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
