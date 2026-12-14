"use client";

import type { ImportItem } from "@app/core/contracts";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { apiErrorCode } from "./api-error-code";
import { importErrorText } from "./import-texts";
import { type ImportsScope, useUndoImport } from "./use-imports";

function countText(count: number): string {
  const n = new Intl.NumberFormat("pt-BR").format(count);
  return count === 1
    ? "O 1 lançamento importado vai para a lixeira."
    : `Os ${n} lançamentos importados vão para a lixeira.`;
}

/**
 * "Desfazer importação" do lote concluído (RF35.Obs1): pede confirmação e chama a API. Quem decide
 * é a API (prazo, folha, lançamentos alterados): a tela só mostra o texto do código recusado. A
 * `deadline` é só informativa (`undoDeadline`).
 */
export function UndoDialog({
  scope,
  item,
  deadline,
}: {
  scope: ImportsScope;
  item: ImportItem;
  deadline: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const undo = useUndoImport(scope, item.id);
  // Trava síncrona: dois cliques no mesmo instante chegam antes de o React desabilitar o botão.
  const sending = useRef(false);

  function openDialog() {
    setError(null);
    setOpen(true);
  }

  async function confirm() {
    if (sending.current) return;
    sending.current = true;
    setError(null);
    try {
      await undo.mutateAsync();
      setOpen(false);
    } catch (e) {
      setError(importErrorText(apiErrorCode(e)));
    } finally {
      sending.current = false;
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <Button variant="outline" onClick={openDialog}>
        Desfazer importação
      </Button>
      {deadline !== null && (
        <p className="text-sm text-muted-foreground">Dá para desfazer até {deadline}.</p>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Desfazer importação</DialogTitle>
            <DialogDescription>
              {countText(item.importedCount)}
              {deadline !== null && ` O prazo para desfazer vai até ${deadline}.`}
            </DialogDescription>
          </DialogHeader>
          {error !== null && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button disabled={undo.isPending} onClick={() => void confirm()}>
              Desfazer
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
