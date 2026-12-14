"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { type UnitOption, UploadForm } from "./upload-form";
import type { ImportsScope } from "./use-imports";

const XML_ONLY = ["nfe_xml"] as const;

/**
 * Botão "Enviar nota (XML)" de Lançamentos (RF31, P18): dono, gerente e lançador. A nota é lida e
 * registrada na própria requisição; o resultado aparece no diálogo.
 */
export function NfeUploadButton({
  scope,
  units,
  defaultUnitId,
}: {
  scope: ImportsScope;
  units: readonly UnitOption[];
  defaultUnitId: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Enviar nota (XML)
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Enviar nota fiscal (XML)</DialogTitle>
            <DialogDescription>
              Escolha o XML da NF-e de compra. Os itens viram lançamentos de despesa.
            </DialogDescription>
          </DialogHeader>
          <UploadForm
            scope={scope}
            kinds={XML_ONLY}
            units={units}
            defaultUnitId={defaultUnitId}
            onQueued={() => {}}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
