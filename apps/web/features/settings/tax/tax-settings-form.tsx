"use client";

import { TAX_DISCLAIMER, TAX_REGIME_CHOICES, type TaxRegimeChoice } from "@app/core";
import type { TaxSettingsResponse, TaxSettingsUpdate } from "@app/core/contracts";
import { useRef, useState } from "react";
import { MoneyInput } from "@/components/money-input";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "@/lib/api/client";
import { type TaxScope, useSaveTaxSettings, useTaxSettings } from "./use-tax-settings";

const REGIME_LABELS: Record<TaxRegimeChoice, string> = {
  mei: "MEI",
  simples_nacional: "Simples Nacional",
  lucro_presumido: "Lucro Presumido",
  lucro_real: "Lucro Real",
  not_sure: "Não sei",
};

const PARAM_LABELS: Record<string, string> = {
  rbt12Cents: "Receita dos últimos 12 meses (RBT12)",
  creditsCents: "Créditos de PIS e COFINS do mês",
};

const FALLBACK_ERROR = "Não foi possível salvar. Tente de novo.";
const SAVED_NOTICE = "Configuração salva.";
/** Quantos meses à frente o mês "a partir de" pode ficar (a API recusa além disso). */
const MAX_MONTHS_AHEAD = 12;

/** Mês "AAAA-MM" somado de `delta` meses, só com inteiros (sem `Date`). */
function addMonths(month: string, delta: number): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const index = year * 12 + (number - 1) + delta;
  const nextYear = Math.floor(index / 12);
  return `${nextYear}-${String((index % 12) + 1).padStart(2, "0")}`;
}

type FormState = {
  enabled: boolean;
  regime: TaxRegimeChoice;
  month: string;
  rbt12Cents: number | null;
  creditsCents: number | null;
};

/** Estado inicial a partir do servidor. O mês nunca fica antes da configuração mais recente. */
function initialState(settings: TaxSettingsResponse, today: string): FormState {
  const current = settings.current;
  const todayMonth = today.slice(0, 7);
  const currentMonth = current === null ? null : current.validFrom.slice(0, 7);
  return {
    enabled: settings.enabled,
    regime: current?.regime ?? "not_sure",
    month: currentMonth !== null && currentMonth > todayMonth ? currentMonth : todayMonth,
    // O MoneyInput não guarda o valor 0: zero e vazio são o mesmo campo vazio (vai como 0 nos créditos).
    rbt12Cents: current?.params.rbt12Cents || null,
    creditsCents: current?.params.creditsCents || null,
  };
}

function paramsFor(
  regime: TaxRegimeChoice,
  state: FormState,
  showRbt12: boolean,
): TaxSettingsUpdate["params"] {
  if (regime === "simples_nacional" && showRbt12 && state.rbt12Cents !== null) {
    return { rbt12Cents: state.rbt12Cents };
  }
  if (regime === "lucro_real") return { creditsCents: state.creditsCents ?? 0 };
  return {};
}

/** Texto fixo por código do servidor; nunca a mensagem bruta da API. */
function errorText(error: unknown): string {
  if (!(error instanceof ApiError)) return FALLBACK_ERROR;
  const body = (error.body ?? {}) as { code?: string; reason?: string; missing?: unknown };
  if (error.status === 403) return "Você não tem permissão para alterar o imposto estimado.";
  if (error.status === 422 && body.code === "tax_settings_invalid") {
    if (body.reason === "regime_required") {
      return "Escolha um regime tributário para ligar o imposto estimado.";
    }
    if (body.reason === "params_missing") {
      const missing = Array.isArray(body.missing) ? body.missing : [];
      const names = missing
        .map((param) => PARAM_LABELS[String(param)])
        .filter((label): label is string => label !== undefined);
      return names.length === 0
        ? "Faltam informações para ligar o imposto estimado."
        : `Faltam informações para ligar o imposto estimado: ${names.join("; ")}.`;
    }
    if (body.reason === "valid_from_invalid") {
      return `O mês escolhido não vale. Use o mês da configuração atual ou um mês até ${MAX_MONTHS_AHEAD} meses à frente.`;
    }
  }
  return FALLBACK_ERROR;
}

type FormProps = {
  settings: TaxSettingsResponse;
  /** Data de negócio de hoje (`AAAA-MM-DD`, America/Sao_Paulo), vinda do servidor. */
  today: string;
  onSubmit: (body: TaxSettingsUpdate) => Promise<TaxSettingsResponse>;
};

/**
 * Configuração do imposto estimado (RF39.R1 a R3, R7): regime, mês de vigência e parâmetros. A tela
 * não calcula nada; o servidor valida e devolve a configuração relida. Só o dono chega aqui.
 */
export function TaxSettingsForm({ settings, today, onSubmit }: FormProps) {
  const [state, setState] = useState<FormState>(() => initialState(settings, today));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const sending = useRef(false);

  const todayMonth = today.slice(0, 7);
  const current = settings.current;
  const currentMonth = current === null ? null : current.validFrom.slice(0, 7);
  const minMonth = currentMonth !== null && currentMonth < todayMonth ? currentMonth : todayMonth;
  const maxMonth = addMonths(todayMonth, MAX_MONTHS_AHEAD);

  const canEnable = state.regime !== "not_sure";
  const showRbt12 = state.regime === "simples_nacional" && !settings.historyComplete;
  const showCredits = state.regime === "lucro_real";
  // Desligar uma opção que está ligada não muda o regime nem o mês: vale a configuração mais recente.
  const turningOff = !state.enabled && settings.enabled && current !== null;

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setSaved(false);
    setState((previous) => ({ ...previous, [key]: value }));
  }

  function bodyOf(): TaxSettingsUpdate {
    if (turningOff && current !== null) {
      return {
        enabled: false,
        regime: current.regime,
        validFrom: `${current.validFrom.slice(0, 7)}-01`,
        params: {
          ...(current.params.rbt12Cents === undefined
            ? {}
            : { rbt12Cents: current.params.rbt12Cents }),
          ...(current.params.creditsCents === undefined
            ? {}
            : { creditsCents: current.params.creditsCents }),
        },
      };
    }
    return {
      enabled: state.enabled,
      regime: state.regime,
      validFrom: `${state.month}-01`,
      params: paramsFor(state.regime, state, showRbt12),
    };
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setError(null);
    setSaved(false);
    try {
      const response = await onSubmit(bodyOf());
      setState(initialState(response, today));
      setSaved(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      sending.current = false;
    }
  }

  return (
    <form onSubmit={submit} className="flex max-w-xl flex-col gap-4" noValidate>
      <p role="note" className="rounded-lg border bg-muted p-3 text-sm text-foreground">
        {TAX_DISCLAIMER}
      </p>

      <div className="flex flex-col gap-1">
        <Label htmlFor="tax-regime">Regime tributário</Label>
        <select
          id="tax-regime"
          className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm pointer-coarse:min-h-11"
          value={state.regime}
          onChange={(e) => {
            const regime = e.target.value as TaxRegimeChoice;
            setSaved(false);
            // "Não sei" não permite ligar: o interruptor volta a desligado.
            setState((previous) => ({
              ...previous,
              regime,
              enabled: regime === "not_sure" ? false : previous.enabled,
            }));
          }}
        >
          {TAX_REGIME_CHOICES.map((choice) => (
            <option key={choice} value={choice}>
              {REGIME_LABELS[choice]}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="tax-enabled" className="gap-3">
          <input
            id="tax-enabled"
            type="checkbox"
            className="size-4 pointer-coarse:size-6"
            checked={state.enabled}
            disabled={!canEnable}
            onChange={(e) => set("enabled", e.target.checked)}
          />
          Calcular o imposto estimado
        </Label>
        {!canEnable && (
          <p className="text-sm text-muted-foreground">
            Escolha um regime tributário para ligar o imposto estimado.
          </p>
        )}
      </div>

      {!turningOff && (
        <div className="flex flex-col gap-1">
          <Label htmlFor="tax-month">A partir de</Label>
          <Input
            id="tax-month"
            type="month"
            value={state.month}
            min={minMonth}
            max={maxMonth}
            onChange={(e) => {
              if (e.target.value !== "") set("month", e.target.value);
            }}
          />
          <p className="text-sm text-muted-foreground">
            Os meses anteriores continuam como estavam.
          </p>
        </div>
      )}

      {showRbt12 && (
        <div className="flex flex-col gap-1">
          <Label htmlFor="tax-rbt12">Receita dos últimos 12 meses (RBT12)</Label>
          <MoneyInput
            id="tax-rbt12"
            value={state.rbt12Cents}
            onChange={(cents) => set("rbt12Cents", cents)}
          />
          <p className="text-sm text-muted-foreground">
            Sua empresa ainda não tem 12 meses de lançamentos. Informe a receita bruta dos 12 meses
            anteriores; quando o histórico estiver completo, o sistema calcula sozinho.
          </p>
        </div>
      )}

      {showCredits && (
        <div className="flex flex-col gap-1">
          <Label htmlFor="tax-credits">Créditos de PIS e COFINS do mês</Label>
          <MoneyInput
            id="tax-credits"
            value={state.creditsCents}
            onChange={(cents) => set("creditsCents", cents)}
          />
          <p className="text-sm text-muted-foreground">Deixe em branco se não houver créditos.</p>
        </div>
      )}

      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="text-sm text-muted-foreground">
          {SAVED_NOTICE}
        </p>
      )}
      <div>
        <Button type="submit">Salvar</Button>
      </div>
    </form>
  );
}

/** Tela de configuração do imposto estimado: lê a configuração e grava pelo cliente validado. */
export function TaxSettingsScreen({ scope, today }: { scope: TaxScope; today: string }) {
  const settings = useTaxSettings(scope);
  const save = useSaveTaxSettings(scope);
  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">Imposto estimado</h1>
      {settings.isPending ? (
        <Skeleton className="h-48 w-full max-w-xl" />
      ) : settings.isError ? (
        <p role="alert" className="text-sm text-destructive">
          Não foi possível carregar a configuração. Tente de novo.
        </p>
      ) : (
        <TaxSettingsForm
          settings={settings.data}
          today={today}
          onSubmit={(body) => save.mutateAsync(body)}
        />
      )}
    </section>
  );
}
