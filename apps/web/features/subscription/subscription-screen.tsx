"use client";

import type { BillingCycle, PaidPlan, PlanDirection } from "@app/core";
import {
  CANCELLATION_REASON_TEXT_MAX,
  CANCELLATION_REASONS,
  type CancellationReason,
  type InvoiceItem as ContractInvoiceItem,
  type SubscriptionView as ContractSubscriptionView,
  type FullSubscriptionView,
  type LimitedSubscriptionView,
  type SubscriptionPaymentMethod,
  type SubscriptionResult,
} from "@app/core/contracts";
import { QueryClient, QueryClientProvider, QueryErrorResetBoundary } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import {
  Component,
  type ErrorInfo,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { ApiError } from "@/lib/api/client";
import type { FullMe } from "@/lib/api/me-contract";
import { formatBusinessDate, formatCents, formatInstant } from "@/lib/format";
import { useIsClient } from "@/lib/use-is-client";
import { FullExport } from "./full-export";
import {
  type InvoiceBadgeVariant,
  type InvoiceItem,
  InvoiceList,
  type InvoiceListState,
} from "./invoice-list";
import { mapSubscriptionError, type SubscriptionApi } from "./subscription-api";
import {
  type SubscriptionAction,
  type SubscriptionBadgeProps,
  type SubscriptionFact,
  type SubscriptionNotice,
  type SubscriptionPlanItem,
  SubscriptionView,
} from "./subscription-view";
import {
  type ActiveQuote,
  type SubscriptionScope,
  useOwnedSubscriptionScope,
  useSubscription,
  useSubscriptionCommand,
  useSubscriptionInvoices,
  useSubscriptionQuote,
  useSubscriptionScope,
} from "./use-subscription";

const TOUCH_TARGET_CLASS = "pointer-coarse:min-h-11 pointer-coarse:min-w-11";
const SELECT_CLASS =
  "h-9 pointer-coarse:min-h-11 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50";
const NUMBER_INPUT_CLASS =
  "h-9 pointer-coarse:min-h-11 w-full rounded-lg border border-input bg-background px-2.5 text-sm tabular-nums text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50";

const PLAN_LABELS: Record<FullSubscriptionView["plan"], string> = {
  trial: "Teste gratuito",
  essential: "Essencial",
  professional: "Profissional",
  founder: "Fundador",
};

const CYCLE_LABELS: Record<BillingCycle, string> = {
  monthly: "Mensal",
  annual: "Anual",
};

const PAYMENT_STATUS_LABELS = {
  up_to_date: "Em dia",
  pending: "Pendente",
  overdue: "Em atraso",
} as const;

const PAYMENT_STATUS_BADGE: Record<keyof typeof PAYMENT_STATUS_LABELS, InvoiceBadgeVariant> = {
  up_to_date: "secondary",
  pending: "outline",
  overdue: "destructive",
};

const PAYMENT_METHOD_LABELS: Record<SubscriptionPaymentMethod, string> = {
  pix: "Pix",
  boleto: "Boleto",
  card: "Cartão",
};

const DIRECTION_LABELS: Record<PlanDirection, string> = {
  initial: "Contratação inicial",
  upgrade: "Upgrade imediato",
  downgrade: "Redução no próximo ciclo",
  equivalent: "Alteração equivalente",
};

const CANCELLATION_REASON_LABELS: Record<CancellationReason, string> = {
  price: "Preço",
  unused: "Não estou usando",
  missing_feature: "Falta alguma funcionalidade",
  restaurant_closed: "Restaurante fechou",
  switched: "Troquei de sistema",
  other: "Outro motivo",
};

function statusBadgeFor(view: ContractSubscriptionView): SubscriptionBadgeProps {
  if (view.mode === "limited") {
    return { label: "Cancelada", variant: "destructive" };
  }
  if (view.accountStatus === "read_only") {
    return { label: "Somente leitura", variant: "destructive" };
  }
  if (view.accountStatus === "canceled") {
    return { label: "Cancelada", variant: "destructive" };
  }
  if (view.plan === "trial") {
    return { label: "Em teste", variant: "secondary" };
  }
  if (view.paymentStatus === "pending") {
    return { label: "Pagamento pendente", variant: "outline" };
  }
  return { label: "Ativa", variant: "default" };
}

function noticeForFullView(view: FullSubscriptionView): SubscriptionNotice | undefined {
  if (view.accountStatus === "read_only") {
    if (view.restrictionReason === "trial_expired") {
      return {
        tone: "warning",
        title: "Período de teste encerrado",
        description:
          "A conta está em modo somente leitura. Escolha um plano abaixo para voltar a lançar imediatamente.",
      };
    }
    if (view.restrictionReason === "overdue") {
      return {
        tone: "destructive",
        title: "Pagamento em atraso",
        description:
          "A conta está em modo somente leitura. Regularize a cobrança em aberto para retomar as alterações.",
      };
    }
    return {
      tone: "destructive",
      title: "Conta em modo somente leitura",
      description:
        "A conta está restrita a consultas no momento. Fale com o suporte se precisar de ajuda.",
    };
  }

  if (view.accountStatus === "canceled") {
    const until = view.dataAvailableUntil
      ? ` até ${formatBusinessDate(view.dataAvailableUntil)}`
      : "";
    return {
      tone: "destructive",
      title: "Conta cancelada",
      description: `Você ainda pode consultar e exportar os dados${until}. Se mudar de ideia, é possível reverter o cancelamento.`,
    };
  }

  if (view.paymentStatus === "pending") {
    return {
      tone: "warning",
      title: "Pagamento pendente",
      description:
        "Sua conta continua ativa e liberada para lançamentos. Regularize a cobrança em aberto para evitar bloqueio.",
    };
  }

  if (view.scheduledChange !== null) {
    return {
      tone: "neutral",
      title: "Alteração de plano agendada",
      description: `Novo plano: ${PLAN_LABELS[view.scheduledChange.plan]} (${CYCLE_LABELS[view.scheduledChange.billingCycle]}, ${view.scheduledChange.contractedUnits} ${view.scheduledChange.contractedUnits === 1 ? "unidade" : "unidades"}), previsto para ${formatBusinessDate(view.scheduledChange.effectiveOn)}.`,
    };
  }

  return undefined;
}

function factsForFullView(view: FullSubscriptionView): SubscriptionFact[] {
  const facts: SubscriptionFact[] = [
    { id: "plan", label: "Plano atual", value: PLAN_LABELS[view.plan] },
  ];

  if (view.billingCycle !== null) {
    facts.push({ id: "cycle", label: "Ciclo", value: CYCLE_LABELS[view.billingCycle] });
  }
  if (view.contractedUnits !== null) {
    facts.push({
      id: "contracted-units",
      label: "Unidades contratadas",
      value: String(view.contractedUnits),
    });
  }
  if (view.trialEndsAt !== null) {
    facts.push({
      id: "trial-ends",
      label: "Fim do período de teste",
      value: formatInstant(view.trialEndsAt),
    });
  }
  if (view.paymentStatus !== null) {
    facts.push({
      id: "payment-status",
      label: "Situação do pagamento",
      value: PAYMENT_STATUS_LABELS[view.paymentStatus],
    });
  }
  if (view.nextBillingOn !== null) {
    facts.push({
      id: "next-billing",
      label: "Próxima cobrança",
      value: formatBusinessDate(view.nextBillingOn),
    });
  }
  if (view.paymentMethodLabel !== null) {
    facts.push({
      id: "payment-method",
      label: "Meio de pagamento",
      value: PAYMENT_METHOD_LABELS[view.paymentMethodLabel],
    });
  }

  facts.push(
    {
      id: "usage-units",
      label: "Unidades ativas",
      value:
        view.limits.maxUnits !== null
          ? `${view.usage.activeUnits} de ${view.limits.maxUnits}`
          : String(view.usage.activeUnits),
    },
    {
      id: "usage-users",
      label: "Usuários ativos",
      value:
        view.limits.maxUsers !== null
          ? `${view.usage.countedUsers} de ${view.limits.maxUsers}`
          : String(view.usage.countedUsers),
    },
    {
      id: "usage-queries",
      label: "Consultas no mês",
      value:
        view.limits.queriesPerMonth !== null
          ? `${view.usage.queriesThisMonth} de ${view.limits.queriesPerMonth}`
          : String(view.usage.queriesThisMonth),
    },
  );

  if (view.dataAvailableUntil !== null) {
    facts.push({
      id: "data-available-until",
      label: "Dados disponíveis até",
      value: formatBusinessDate(view.dataAvailableUntil),
    });
  }
  if (view.cancellation !== null) {
    facts.push({
      id: "cancellation-info",
      label: "Cancelamento registrado",
      value: `${formatInstant(view.cancellation.requestedAt)} · ${CANCELLATION_REASON_LABELS[view.cancellation.reason]}`,
    });
  }

  return facts;
}

function factsForLimitedView(view: LimitedSubscriptionView): SubscriptionFact[] {
  return [
    { id: "limited-status", label: "Situação", value: "Cancelada (acesso limitado)" },
    { id: "limited-cancel-id", label: "Código do cancelamento", value: view.cancellationId },
    {
      id: "limited-delivery-until",
      label: "Prazo de entrega",
      value: view.deliveryUntil ? formatInstant(view.deliveryUntil) : "Em preparação",
    },
    {
      id: "limited-delivery-package",
      label: "Entrega de dados",
      value: view.actions.canAccessDelivery
        ? "Pacote pronto para entrega"
        : view.deliveryPackageId
          ? "Pacote registrado"
          : "Indisponível no momento",
    },
  ];
}

function pickRegularizableInvoiceId(items: readonly ContractInvoiceItem[]): string | null {
  // Precedência da Spec §2: fatura exigível mais antiga em aberto (a lista vem em ordem decrescente).
  const overdue = items.filter((item) => item.paymentStatus === "overdue");
  const oldestOverdue = overdue.at(-1);
  if (oldestOverdue) return oldestOverdue.id;
  const pending = items.filter((item) => item.paymentStatus === "pending");
  const oldestPending = pending.at(-1);
  return oldestPending ? oldestPending.id : null;
}

function feedbackTextFor(result: SubscriptionResult): string {
  if (result.status === "pending") {
    return result.nextAction
      ? `Solicitação registrada e em processamento. Referência: ${result.nextAction}.`
      : "Solicitação registrada e em processamento.";
  }
  return "Alteração na assinatura confirmada com sucesso.";
}

function availableCyclesOf(catalog: FullSubscriptionView["catalog"]): BillingCycle[] {
  const cycles: BillingCycle[] = [];
  if (catalog.some((item) => item.prices.monthly !== null)) cycles.push("monthly");
  if (catalog.some((item) => item.prices.annual !== null)) cycles.push("annual");
  return cycles;
}

type BoundaryProps = { onReset(): void; children: ReactNode };
type BoundaryState = { failed: boolean };

class SubscriptionErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Nenhum dado do tenant ou exceção bruta é registrado aqui (RNF11).
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border p-4 text-sm">
        <p className="font-medium text-foreground">
          Não foi possível exibir os dados da assinatura.
        </p>
        <Button
          type="button"
          variant="outline"
          className={TOUCH_TARGET_CLASS}
          onClick={() => {
            this.props.onReset();
            this.setState({ failed: false });
          }}
        >
          Tentar novamente
        </Button>
      </div>
    );
  }
}

function QuoteSummaryCard({
  activeQuote,
  canChangePlan,
  pending,
  onConfirm,
  onDismiss,
}: {
  activeQuote: ActiveQuote;
  canChangePlan: boolean;
  pending: boolean;
  onConfirm: () => void;
  onDismiss: () => void;
}) {
  const { selection, response } = activeQuote;
  const hasExcess = response.excessUnits > 0 || response.excessUsers > 0;
  const isDowngrade = response.direction === "downgrade";
  const confirmLabel = isDowngrade
    ? "Confirmar redução"
    : response.direction === "initial"
      ? "Contratar plano"
      : "Confirmar alteração";

  return (
    <Card className="min-w-0 border-primary/30">
      <CardHeader className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="font-heading text-base font-medium">Cotação calculada</CardTitle>
          <Badge variant="outline">{DIRECTION_LABELS[response.direction]}</Badge>
        </div>
        <CardDescription className="break-words">
          {PLAN_LABELS[selection.plan]} · {CYCLE_LABELS[selection.billingCycle]} ·{" "}
          {selection.contractedUnits} {selection.contractedUnits === 1 ? "unidade" : "unidades"}
        </CardDescription>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="min-w-0 rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs font-medium text-muted-foreground">Valor total</dt>
            <dd className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {formatCents(response.totalCents)}
            </dd>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs font-medium text-muted-foreground">Desconto aplicado</dt>
            <dd className="mt-1 text-sm font-medium tabular-nums text-foreground">
              {formatCents(response.discountCents)}
            </dd>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs font-medium text-muted-foreground">Início previsto</dt>
            <dd className="mt-1 text-sm font-medium text-foreground">
              {formatBusinessDate(response.effectiveOn)}
            </dd>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-muted/20 p-3">
            <dt className="text-xs font-medium text-muted-foreground">Cotação válida até</dt>
            <dd className="mt-1 text-sm font-medium text-foreground">
              {formatInstant(response.expiresAt)}
            </dd>
          </div>
        </dl>

        {hasExcess ? (
          <div
            role="note"
            className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"
          >
            <p className="font-medium text-foreground">Uso acima do limite do plano escolhido</p>
            <p className="mt-1 break-words text-muted-foreground">
              Excedente informado pelo servidor:{" "}
              {response.excessUnits > 0
                ? `${response.excessUnits} ${response.excessUnits === 1 ? "unidade" : "unidades"}`
                : null}
              {response.excessUnits > 0 && response.excessUsers > 0 ? " e " : null}
              {response.excessUsers > 0
                ? `${response.excessUsers} ${response.excessUsers === 1 ? "usuário" : "usuários"}`
                : null}
              .
            </p>
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2">
          {canChangePlan ? (
            <Button
              type="button"
              className={TOUCH_TARGET_CLASS}
              disabled={pending}
              onClick={onConfirm}
            >
              {pending ? "Enviando…" : confirmLabel}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            className={TOUCH_TARGET_CLASS}
            disabled={pending}
            onClick={onDismiss}
          >
            Fechar cotação
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/** Título do bloco e o nível dele na página que o hospeda. */
type SubscriptionHeading = { title: string; headingLevel: "h1" | "h2" };

const PAGE_HEADING: SubscriptionHeading = { title: "Assinatura", headingLevel: "h1" };

export interface SubscriptionScreenProps {
  me: FullMe;
  /** Injetado apenas em testes; em produção usa `useSubscriptionScope` com `X-Context`. */
  api?: SubscriptionApi;
  /** Callback opcional para atualizar a casca (padrão: `router.refresh()`). */
  onRefreshShell?: () => void;
  /** Callback opcional para recarregar a página em 409 `context_changed`. */
  onReloadPage?: () => void;
}

/**
 * Assinatura, faturas e pacote de um escopo, sem saber se ele é a empresa ativa ou um vínculo sem
 * unidade. O que aparece sai de `mode` e `actions` da visão, nunca do papel na sessão.
 */
function SubscriptionPanel({
  scope,
  heading,
  onChanged: refreshShell,
  onReloadPage,
}: {
  scope: SubscriptionScope;
  heading: SubscriptionHeading;
  /** Depois de um comando, de D90 ou de uma confirmação: quem hospeda relê o que mostra fora daqui. */
  onChanged: () => void;
  onReloadPage?: () => void;
}) {
  const isClient = useIsClient();
  const reloadPage = onReloadPage ?? (() => window.location.reload());
  const subHeadingLevel = heading.headingLevel === "h1" ? "h2" : "h3";
  const tenantScopeKey = scope.id;

  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [reverseDialogOpen, setReverseDialogOpen] = useState(false);
  const [downgradeDialogOpen, setDowngradeDialogOpen] = useState(false);
  const anyDialogOpen = cancelDialogOpen || reverseDialogOpen || downgradeDialogOpen;
  // Com um diálogo aberto a volta à aba não relê nada: se a empresa mudou em outra aba, a leitura
  // daria 409, a página recarregaria e o motivo digitado sumiria. O comando ainda recebe o 409.
  const refetchOnWindowFocus = !anyDialogOpen;

  const subscriptionQuery = useSubscription(scope, { enabled: isClient, refetchOnWindowFocus });
  const view = subscriptionQuery.data;

  const canFetchInvoices =
    isClient && view?.mode === "full" && view.actions.canViewInvoices === true;
  const [invoiceCursor, setInvoiceCursor] = useState<string | undefined>(undefined);
  const invoicesQuery = useSubscriptionInvoices(scope, {
    enabled: canFetchInvoices,
    cursor: invoiceCursor,
    refetchOnWindowFocus,
  });

  const quoteHook = useSubscriptionQuote(scope);
  // Situação que a casca já conhece. Nula: a próxima visão vira a referência, sem reler nada.
  const shellStatusRef = useRef<string | null>(null);
  const commandHook = useSubscriptionCommand(scope, () => {
    shellStatusRef.current = null;
    refreshShell();
  });

  const [selectedCycle, setSelectedCycle] = useState<BillingCycle>("monthly");
  const [selectedUnitsInput, setSelectedUnitsInput] = useState<string>("1");

  const [cancelReason, setCancelReason] = useState<CancellationReason>("price");
  const [cancelReasonText, setCancelReasonText] = useState("");

  const cycleSelectId = useId();
  const unitsInputId = useId();
  const cancelReasonId = useId();
  const cancelDetailsId = useId();

  const feedbackFocusRef = useRef<HTMLDivElement | null>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const previousModeRef = useRef<ContractSubscriptionView["mode"] | null>(null);
  const initializedForScopeRef = useRef<string | null>(null);

  const previousScopeRef = useRef(tenantScopeKey);

  // Troca de empresa/unidade limpa diálogos, paginação e seleção anterior.
  useEffect(() => {
    if (previousScopeRef.current === tenantScopeKey) return;
    previousScopeRef.current = tenantScopeKey;
    setInvoiceCursor(undefined);
    setCancelDialogOpen(false);
    setReverseDialogOpen(false);
    setDowngradeDialogOpen(false);
    setCancelReason("price");
    setCancelReasonText("");
    initializedForScopeRef.current = null;
    previousModeRef.current = null;
    shellStatusRef.current = null;
  }, [tenantScopeKey]);

  // Inicializa seleção de simulação uma vez por empresa quando a visão completa chega.
  useEffect(() => {
    if (view?.mode !== "full") return;
    if (initializedForScopeRef.current === tenantScopeKey) return;
    initializedForScopeRef.current = tenantScopeKey;

    const cycles = availableCyclesOf(view.catalog);
    if (view.billingCycle && cycles.includes(view.billingCycle)) {
      setSelectedCycle(view.billingCycle);
    } else if (cycles[0]) {
      setSelectedCycle(cycles[0]);
    }
    const initialUnits = Math.max(1, view.contractedUnits ?? view.usage.activeUnits ?? 1);
    setSelectedUnitsInput(String(initialUnits));
  }, [view, tenantScopeKey]);

  const refreshShellRef = useRef(refreshShell);
  refreshShellRef.current = refreshShell;

  // Ao mudar de variante (full <-> limited), move foco para o contêiner previsível e atualiza quem
  // hospeda: a mudança pode vir só do prazo (D90), sem comando, e a faixa prometeria o que acabou.
  useEffect(() => {
    if (!view) return;
    if (previousModeRef.current !== null && previousModeRef.current !== view.mode) {
      feedbackFocusRef.current?.focus();
      refreshShellRef.current();
    }
    previousModeRef.current = view.mode;
  }, [view]);

  // A cobrança confirma depois do comando: a visão relida muda de situação e a faixa da casca
  // seguiria em "somente leitura". Durante um comando, quem atualiza a casca é ele.
  const commandPending = commandHook.pending;
  useEffect(() => {
    if (!view || commandPending) return;
    const status = view.mode === "full" ? view.accountStatus : null;
    const known = shellStatusRef.current;
    shellStatusRef.current = status;
    if (known !== null && status !== null && known !== status) refreshShellRef.current();
  }, [view, commandPending]);

  function captureTrigger() {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      lastTriggerRef.current = document.activeElement;
    }
  }

  function restoreFocus(preferFeedback = false) {
    queueMicrotask(() => {
      if (preferFeedback && feedbackFocusRef.current) {
        feedbackFocusRef.current.focus();
        return;
      }
      const target = lastTriggerRef.current;
      if (target?.isConnected && !target.hasAttribute("disabled")) {
        target.focus();
      } else {
        feedbackFocusRef.current?.focus();
      }
    });
  }

  const parsedUnits = useMemo(() => {
    const parsed = Number.parseInt(selectedUnitsInput, 10);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
  }, [selectedUnitsInput]);

  const invoiceItems = invoicesQuery.data?.items ?? [];
  const regularizableInvoiceId = useMemo(
    () => pickRegularizableInvoiceId(invoiceItems),
    [invoiceItems],
  );

  async function handleQuotePlan(plan: PaidPlan) {
    if (view?.mode !== "full" || !view.actions.canQuote) return;
    commandHook.clearStatus();
    await quoteHook.requestQuote(
      { plan, billingCycle: selectedCycle, contractedUnits: parsedUnits },
      view.version,
    );
  }

  async function handleConfirmPlanChange() {
    if (view?.mode !== "full" || !view.actions.canChangePlan || !quoteHook.quote) return;
    const outcome = await commandHook.execute({
      action: "changePlan",
      expectedVersion: view.version,
      quoteId: quoteHook.quote.response.quoteId,
    });
    if (!outcome) return;
    if (outcome.ok) {
      setDowngradeDialogOpen(false);
      quoteHook.clearQuote();
      restoreFocus(true);
    } else if (outcome.error.isQuoteExpired) {
      setDowngradeDialogOpen(false);
      quoteHook.clearQuote();
      restoreFocus(true);
    } else if (outcome.error.isContextChanged) {
      // Preserva entrada local sem fechar o diálogo nem reenviar.
    } else {
      setDowngradeDialogOpen(false);
      restoreFocus(true);
    }
  }

  async function handleConfirmCancel() {
    if (view?.mode !== "full" || !view.actions.canCancel) return;
    const trimmed = cancelReasonText.trim();
    const outcome = await commandHook.execute({
      action: "cancel",
      expectedVersion: view.version,
      reason: cancelReason,
      ...(trimmed.length > 0 ? { reasonText: trimmed } : {}),
    });
    if (!outcome) return;
    if (outcome.ok) {
      setCancelDialogOpen(false);
      setCancelReasonText("");
      quoteHook.clearQuote();
      restoreFocus(true);
    }
    // Em erro (incluindo 409 context_changed), mantém diálogo aberto com motivo e texto preservados.
  }

  async function handleConfirmReverse() {
    if (!view) return;
    const cancellationId =
      view.mode === "limited" ? view.cancellationId : (view.cancellation?.id ?? null);
    if (!view.actions.canReverse || !cancellationId) return;
    const outcome = await commandHook.execute({
      action: "reverse",
      expectedVersion: view.version,
      cancellationId,
    });
    if (!outcome) return;
    if (outcome.ok) {
      setReverseDialogOpen(false);
      restoreFocus(true);
    }
  }

  async function handleRegularize(invoiceId: string) {
    if (view?.mode !== "full" || !view.actions.canRegularize) return;
    const outcome = await commandHook.execute({
      action: "regularize",
      expectedVersion: view.version,
      invoiceId,
    });
    if (outcome?.ok) {
      restoreFocus(true);
    }
  }

  const pageLevelAlert = !anyDialogOpen ? (commandHook.error ?? quoteHook.error) : null;
  const refreshingView = subscriptionQuery.isFetching;
  const actionsBusy = commandHook.pending || refreshingView;
  const quoteBusy = quoteHook.pending || actionsBusy;

  if (!isClient || subscriptionQuery.isPending) {
    return (
      <SubscriptionView
        {...heading}
        description="Acompanhe plano, limites e faturas da empresa."
        state={{ status: "loading", message: "Carregando dados da assinatura…" }}
      />
    );
  }

  if (subscriptionQuery.isError || !view) {
    const mapped = mapSubscriptionError(subscriptionQuery.error);
    const isUnavailable = mapped.code === "service_unavailable" || mapped.code === "network";
    return (
      <SubscriptionView
        {...heading}
        description="Acompanhe plano, limites e faturas da empresa."
        state={
          isUnavailable
            ? {
                status: "unavailable",
                title: "Assinatura indisponível no momento",
                description: mapped.message,
                retryLabel: "Tentar novamente",
                retrying: subscriptionQuery.isFetching,
                onRetry: () => void subscriptionQuery.refetch(),
              }
            : {
                status: "error",
                title: "Não foi possível carregar a assinatura",
                description: mapped.message,
                retryLabel: "Tentar novamente",
                retrying: subscriptionQuery.isFetching,
                onRetry: () => void subscriptionQuery.refetch(),
              }
        }
      />
    );
  }

  // Variante estritamente limitada pós-D90 (RF37.R6, DD-55): zero campos ou ações comerciais.
  if (view.mode === "limited") {
    const limitedActions: SubscriptionAction[] = [];
    if (view.actions.canReverse) {
      limitedActions.push({
        id: "reverse",
        label: "Reverter cancelamento",
        variant: "default",
        disabled: actionsBusy,
        onClick: () => {
          captureTrigger();
          commandHook.clearStatus();
          setReverseDialogOpen(true);
        },
      });
    }

    return (
      <div className="min-w-0 space-y-6">
        <div ref={feedbackFocusRef} tabIndex={-1} className="outline-none">
          {pageLevelAlert ? (
            <div
              role="alert"
              className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"
            >
              <p className="break-words text-foreground">{pageLevelAlert.message}</p>
              {pageLevelAlert.isContextChanged ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={TOUCH_TARGET_CLASS}
                  onClick={reloadPage}
                >
                  Recarregar página
                </Button>
              ) : pageLevelAlert.isStale ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={TOUCH_TARGET_CLASS}
                  disabled={refreshingView}
                  onClick={() => void subscriptionQuery.refetch()}
                >
                  Atualizar dados
                </Button>
              ) : null}
            </div>
          ) : null}
          {commandHook.lastResult ? (
            <div
              role="status"
              className="mb-4 rounded-lg border border-border bg-muted/40 p-3 text-sm text-foreground"
            >
              {feedbackTextFor(commandHook.lastResult)}
            </div>
          ) : null}
        </div>

        <SubscriptionView
          {...heading}
          description="Acesso limitado após o prazo do cancelamento."
          statusBadge={statusBadgeFor(view)}
          state={{
            status: "ready",
            summaryTitle: "Acesso limitado",
            summaryDescription:
              "Somente informações de entrega de dados e reversão estão disponíveis neste momento.",
            notice: {
              tone: "warning",
              title: "Conta em acesso limitado",
              description: view.actions.canAccessDelivery
                ? "O pacote de dados está disponível para entrega dentro do prazo informado."
                : "Você pode reverter o cancelamento enquanto a conta não for encerrada.",
            },
            facts: factsForLimitedView(view),
            actions: limitedActions,
          }}
        >
          {view.actions.canAccessDelivery && view.deliveryPackageId !== null ? (
            <FullExport
              scope={scope}
              deliveryPackageId={view.deliveryPackageId}
              headingLevel={subHeadingLevel}
            />
          ) : null}
        </SubscriptionView>

        <AlertDialog
          open={reverseDialogOpen}
          onOpenChange={(open) => {
            setReverseDialogOpen(open);
            if (!open) restoreFocus();
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Reverter cancelamento</AlertDialogTitle>
              <AlertDialogDescription>
                Ao confirmar, o cancelamento será revertido e a conta voltará à situação
                correspondente aos pagamentos vigentes.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {commandHook.error ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-foreground"
              >
                <p className="break-words">{commandHook.error.message}</p>
                {commandHook.error.isContextChanged ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={`mt-2 ${TOUCH_TARGET_CLASS}`}
                    onClick={reloadPage}
                  >
                    Recarregar página
                  </Button>
                ) : null}
              </div>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel className={TOUCH_TARGET_CLASS} disabled={commandHook.pending}>
                Voltar
              </AlertDialogCancel>
              <AlertDialogAction
                className={TOUCH_TARGET_CLASS}
                disabled={commandHook.pending}
                onClick={() => void handleConfirmReverse()}
              >
                {commandHook.pending ? "Revertendo…" : "Confirmar reversão"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    );
  }

  // Modo completo (`mode === "full"`).
  const summaryActions: SubscriptionAction[] = [];
  if (view.actions.canRegularize) {
    summaryActions.push({
      id: "regularize",
      label: "Regularizar cobrança",
      variant: "default",
      disabled: actionsBusy || regularizableInvoiceId === null,
      onClick: () => {
        if (!regularizableInvoiceId) return;
        captureTrigger();
        void handleRegularize(regularizableInvoiceId);
      },
    });
  }
  if (view.actions.canReverse && view.cancellation !== null) {
    summaryActions.push({
      id: "reverse",
      label: "Reverter cancelamento",
      variant: "default",
      disabled: actionsBusy,
      onClick: () => {
        captureTrigger();
        commandHook.clearStatus();
        setReverseDialogOpen(true);
      },
    });
  }
  if (view.actions.canCancel) {
    summaryActions.push({
      id: "cancel",
      label: "Cancelar assinatura",
      variant: "destructive",
      disabled: actionsBusy,
      onClick: () => {
        captureTrigger();
        commandHook.clearStatus();
        setCancelDialogOpen(true);
      },
    });
  }

  const cycles = availableCyclesOf(view.catalog);
  const effectiveCycle: BillingCycle = cycles.includes(selectedCycle)
    ? selectedCycle
    : (cycles[0] ?? "monthly");

  const planItems: SubscriptionPlanItem[] = view.catalog.map((option) => {
    const cyclePrice = option.prices[effectiveCycle];
    const isCurrent = view.plan === option.plan && view.billingCycle === effectiveCycle;
    const details: SubscriptionFact[] = [
      {
        id: `${option.plan}-units`,
        label: "Limite de unidades",
        value: option.maxUnits !== null ? `Até ${option.maxUnits}` : "A definir",
      },
      {
        id: `${option.plan}-users`,
        label: "Limite de usuários",
        value: option.maxUsers !== null ? `Até ${option.maxUsers}` : "A definir",
      },
      {
        id: `${option.plan}-queries`,
        label: "Consultas WhatsApp/mês",
        value: option.queriesPerMonth !== null ? String(option.queriesPerMonth) : "A definir",
      },
    ];

    return {
      id: option.plan,
      name: PLAN_LABELS[option.plan],
      priceLabel: cyclePrice ? formatCents(cyclePrice.firstUnitCents) : "Indisponível neste ciclo",
      billingNote: cyclePrice
        ? `1ª unidade (${CYCLE_LABELS[effectiveCycle].toLowerCase()}) · adicional: ${formatCents(cyclePrice.additionalUnitCents)}`
        : undefined,
      badge: isCurrent ? { label: "Atual", variant: "default" } : undefined,
      isCurrent,
      details,
      action:
        view.actions.canQuote && cyclePrice !== null
          ? {
              label:
                quoteHook.pending && quoteHook.pendingPlan === option.plan
                  ? "Cotando…"
                  : "Cotar plano",
              ariaLabel: `Cotar plano ${PLAN_LABELS[option.plan]}`,
              variant: isCurrent ? "outline" : "default",
              disabled: quoteBusy,
              onSelect: () => void handleQuotePlan(option.plan),
            }
          : undefined,
    };
  });

  const showPlansSection =
    view.actions.canQuote || view.actions.canChangePlan || view.catalog.length > 0;

  let invoicesState: InvoiceListState;
  if (invoicesQuery.isPending) {
    invoicesState = { status: "loading", message: "Carregando faturas…" };
  } else if (invoicesQuery.isError) {
    const mapped = mapSubscriptionError(invoicesQuery.error);
    invoicesState =
      mapped.code === "service_unavailable" || mapped.code === "network"
        ? {
            status: "unavailable",
            title: "Histórico de faturas indisponível",
            description: mapped.message,
            retryLabel: "Tentar novamente",
            retrying: invoicesQuery.isFetching,
            onRetry: () => void invoicesQuery.refetch(),
          }
        : {
            status: "error",
            title: "Não foi possível carregar as faturas",
            description: mapped.message,
            retryLabel: "Tentar novamente",
            retrying: invoicesQuery.isFetching,
            onRetry: () => void invoicesQuery.refetch(),
          };
  } else {
    const mappedInvoices: InvoiceItem[] = invoiceItems.map((inv) => {
      const canPayThis =
        view.actions.canRegularize &&
        (inv.paymentStatus === "overdue" || inv.paymentStatus === "pending");
      return {
        id: inv.id,
        referenceLabel: `${PLAN_LABELS[inv.plan]} · ${CYCLE_LABELS[inv.billingCycle]}`,
        dateLabel: formatBusinessDate(inv.dueOn),
        note: `Emissão: ${formatBusinessDate(inv.issuedOn)}`,
        amountLabel: formatCents(inv.amountCents),
        statusLabel: PAYMENT_STATUS_LABELS[inv.paymentStatus],
        statusVariant: PAYMENT_STATUS_BADGE[inv.paymentStatus],
        action: canPayThis
          ? {
              label: "Regularizar",
              ariaLabel: `Regularizar fatura de ${formatBusinessDate(inv.dueOn)}`,
              disabled: actionsBusy,
              onSelect: () => {
                captureTrigger();
                void handleRegularize(inv.id);
              },
            }
          : undefined,
      };
    });
    invoicesState = {
      status: "ready",
      items: mappedInvoices,
      emptyTitle: "Nenhuma fatura registrada",
      emptyDescription: "Quando houver cobranças emitidas, elas aparecerão aqui.",
    };
  }

  return (
    <div className="min-w-0 space-y-6">
      <div ref={feedbackFocusRef} tabIndex={-1} className="outline-none">
        {pageLevelAlert ? (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"
          >
            <p className="break-words text-foreground">{pageLevelAlert.message}</p>
            {pageLevelAlert.isContextChanged ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOUCH_TARGET_CLASS}
                onClick={reloadPage}
              >
                Recarregar página
              </Button>
            ) : pageLevelAlert.isStale ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOUCH_TARGET_CLASS}
                disabled={refreshingView}
                onClick={() => void subscriptionQuery.refetch()}
              >
                Atualizar dados
              </Button>
            ) : null}
          </div>
        ) : null}
        {commandHook.lastResult && !invoicesQuery.isPending ? (
          <div
            role="status"
            className="mb-4 rounded-lg border border-border bg-muted/40 p-3 text-sm text-foreground"
          >
            {feedbackTextFor(commandHook.lastResult)}
          </div>
        ) : null}
      </div>

      <SubscriptionView
        {...heading}
        description="Plano, situação da conta e histórico de cobranças."
        statusBadge={statusBadgeFor(view)}
        state={{
          status: "ready",
          summaryTitle: "Resumo da assinatura",
          facts: factsForFullView(view),
          notice: noticeForFullView(view),
          actions: summaryActions,
          plansSection: showPlansSection
            ? {
                title: "Planos disponíveis",
                description:
                  "Os valores finais, descontos e datas de vigência são calculados exclusivamente pelo servidor ao solicitar a cotação.",
                items: planItems,
                emptyTitle: "Nenhum plano disponível para contratação",
                emptyDescription:
                  "As opções de plano não estão disponíveis no momento para esta conta.",
              }
            : undefined,
        }}
      >
        {view.actions.canQuote && view.catalog.length > 0 ? (
          <Card className="min-w-0">
            <CardHeader className="min-w-0">
              <CardTitle className="font-heading text-base font-medium">
                Opções para cotação
              </CardTitle>
              <CardDescription>
                Escolha o ciclo e a quantidade de unidades antes de solicitar a cotação de um plano.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor={cycleSelectId}
                  className="block text-sm font-medium text-foreground"
                >
                  Ciclo de cobrança
                </label>
                <select
                  id={cycleSelectId}
                  className={SELECT_CLASS}
                  value={effectiveCycle}
                  disabled={cycles.length === 0 || quoteBusy}
                  onChange={(event) => {
                    const next = event.target.value as BillingCycle;
                    setSelectedCycle(next);
                    quoteHook.clearQuote();
                  }}
                >
                  {cycles.map((cycle) => (
                    <option key={cycle} value={cycle}>
                      {CYCLE_LABELS[cycle]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="min-w-0 space-y-1.5">
                <label htmlFor={unitsInputId} className="block text-sm font-medium text-foreground">
                  Unidades contratadas
                </label>
                <input
                  id={unitsInputId}
                  type="number"
                  min={1}
                  step={1}
                  inputMode="numeric"
                  className={NUMBER_INPUT_CLASS}
                  value={selectedUnitsInput}
                  disabled={quoteBusy}
                  onChange={(event) => {
                    setSelectedUnitsInput(event.target.value);
                    quoteHook.clearQuote();
                  }}
                />
              </div>
            </CardContent>
          </Card>
        ) : null}

        {quoteHook.quote ? (
          <QuoteSummaryCard
            activeQuote={quoteHook.quote}
            canChangePlan={view.actions.canChangePlan}
            pending={actionsBusy}
            onConfirm={() => {
              if (!quoteHook.quote) return;
              if (quoteHook.quote.response.direction === "downgrade") {
                captureTrigger();
                commandHook.clearStatus();
                setDowngradeDialogOpen(true);
              } else {
                void handleConfirmPlanChange();
              }
            }}
            onDismiss={() => quoteHook.clearQuote()}
          />
        ) : null}

        {view.actions.canViewInvoices ? (
          <div className="min-w-0 space-y-3">
            <InvoiceList
              title="Faturas"
              headingLevel={subHeadingLevel}
              description="Histórico de cobranças exibido na ordem enviada pelo servidor."
              state={invoicesState}
            />
            {invoicesQuery.data?.nextCursor ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className={TOUCH_TARGET_CLASS}
                  disabled={invoicesQuery.isFetching}
                  onClick={() => setInvoiceCursor(invoicesQuery.data?.nextCursor ?? undefined)}
                >
                  Próxima página de faturas
                </Button>
                {invoiceCursor ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className={TOUCH_TARGET_CLASS}
                    disabled={invoicesQuery.isFetching}
                    onClick={() => setInvoiceCursor(undefined)}
                  >
                    Voltar ao início
                  </Button>
                ) : null}
              </div>
            ) : invoiceCursor ? (
              <div>
                <Button
                  type="button"
                  variant="ghost"
                  className={TOUCH_TARGET_CLASS}
                  disabled={invoicesQuery.isFetching}
                  onClick={() => setInvoiceCursor(undefined)}
                >
                  Voltar ao início
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {view.actions.canExportFull ? (
          <FullExport scope={scope} headingLevel={subHeadingLevel} />
        ) : null}
      </SubscriptionView>

      {/* Diálogo de cancelamento com motivo RF37.R5 e Textarea opcional */}
      <AlertDialog
        open={cancelDialogOpen}
        onOpenChange={(open) => {
          setCancelDialogOpen(open);
          if (!open) restoreFocus();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancelar assinatura</AlertDialogTitle>
            <AlertDialogDescription>
              Ao cancelar, as novas alterações serão interrompidas e seus dados continuarão
              disponíveis para consulta e exportação por 90 dias.
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor={cancelReasonId} className="block text-sm font-medium text-foreground">
                Motivo do cancelamento
              </label>
              <select
                id={cancelReasonId}
                className={SELECT_CLASS}
                value={cancelReason}
                disabled={commandHook.pending}
                onChange={(event) => setCancelReason(event.target.value as CancellationReason)}
              >
                {CANCELLATION_REASONS.map((reason) => (
                  <option key={reason} value={reason}>
                    {CANCELLATION_REASON_LABELS[reason]}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor={cancelDetailsId}
                className="block text-sm font-medium text-foreground"
              >
                Detalhes (opcional)
              </label>
              <Textarea
                id={cancelDetailsId}
                maxLength={CANCELLATION_REASON_TEXT_MAX}
                placeholder="Conte brevemente o motivo, se desejar."
                value={cancelReasonText}
                disabled={commandHook.pending}
                onChange={(event) => setCancelReasonText(event.target.value)}
              />
            </div>

            {commandHook.error ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-foreground"
              >
                <p className="break-words">{commandHook.error.message}</p>
                {commandHook.error.isContextChanged ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={`mt-2 ${TOUCH_TARGET_CLASS}`}
                    onClick={reloadPage}
                  >
                    Recarregar página
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>

          <AlertDialogFooter>
            <AlertDialogCancel className={TOUCH_TARGET_CLASS} disabled={commandHook.pending}>
              Voltar
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className={TOUCH_TARGET_CLASS}
              disabled={commandHook.pending}
              onClick={() => void handleConfirmCancel()}
            >
              {commandHook.pending ? "Cancelando…" : "Confirmar cancelamento"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Diálogo de reversão de cancelamento */}
      <AlertDialog
        open={reverseDialogOpen}
        onOpenChange={(open) => {
          setReverseDialogOpen(open);
          if (!open) restoreFocus();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reverter cancelamento</AlertDialogTitle>
            <AlertDialogDescription>
              Ao confirmar, o cancelamento será revertido e a conta voltará à situação
              correspondente aos pagamentos vigentes.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {commandHook.error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-foreground"
            >
              <p className="break-words">{commandHook.error.message}</p>
              {commandHook.error.isContextChanged ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={`mt-2 ${TOUCH_TARGET_CLASS}`}
                  onClick={reloadPage}
                >
                  Recarregar página
                </Button>
              ) : null}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel className={TOUCH_TARGET_CLASS} disabled={commandHook.pending}>
              Voltar
            </AlertDialogCancel>
            <AlertDialogAction
              className={TOUCH_TARGET_CLASS}
              disabled={commandHook.pending}
              onClick={() => void handleConfirmReverse()}
            >
              {commandHook.pending ? "Revertendo…" : "Confirmar reversão"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Diálogo de confirmação de redução (Spec §8) */}
      <AlertDialog
        open={downgradeDialogOpen}
        onOpenChange={(open) => {
          setDowngradeDialogOpen(open);
          if (!open) restoreFocus();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirmar redução de plano</AlertDialogTitle>
            <AlertDialogDescription>
              {quoteHook.quote
                ? `A redução para ${PLAN_LABELS[quoteHook.quote.selection.plan]} (${formatCents(quoteHook.quote.response.totalCents)}) está prevista para ${formatBusinessDate(quoteHook.quote.response.effectiveOn)}. Os limites serão revalidados na virada do ciclo.`
                : "Confirme para agendar a redução do plano."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {commandHook.error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-foreground"
            >
              <p className="break-words">{commandHook.error.message}</p>
              {commandHook.error.isContextChanged ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={`mt-2 ${TOUCH_TARGET_CLASS}`}
                  onClick={reloadPage}
                >
                  Recarregar página
                </Button>
              ) : null}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel className={TOUCH_TARGET_CLASS} disabled={commandHook.pending}>
              Voltar
            </AlertDialogCancel>
            <AlertDialogAction
              className={TOUCH_TARGET_CLASS}
              disabled={commandHook.pending}
              onClick={() => void handleConfirmPlanChange()}
            >
              {commandHook.pending ? "Confirmando…" : "Confirmar alteração"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Fronteira de erro e `<Suspense>` próprios; `scopeKey` reinicia os dois ao trocar de escopo. */
function SubscriptionBoundary({
  scopeKey,
  heading,
  children,
}: {
  scopeKey: string;
  heading: SubscriptionHeading;
  children: ReactNode;
}) {
  return (
    <QueryErrorResetBoundary>
      {({ reset }) => (
        <SubscriptionErrorBoundary key={scopeKey} onReset={reset}>
          <Suspense
            fallback={
              <SubscriptionView
                {...heading}
                description="Acompanhe plano, limites e faturas da empresa."
                state={{ status: "loading", message: "Carregando dados da assinatura…" }}
              />
            }
          >
            {children}
          </Suspense>
        </SubscriptionErrorBoundary>
      )}
    </QueryErrorResetBoundary>
  );
}

function SessionSubscription({ me, api, onRefreshShell, onReloadPage }: SubscriptionScreenProps) {
  const router = useRouter();
  const scope = useSubscriptionScope(me, api);
  return (
    <SubscriptionPanel
      scope={scope}
      heading={PAGE_HEADING}
      onChanged={onRefreshShell ?? (() => router.refresh())}
      onReloadPage={onReloadPage}
    />
  );
}

/**
 * Tela de assinatura do dono (`/configuracoes/assinatura`), protegida por fronteira de erro
 * e `<Suspense>` locais (sem dependência de outras features).
 */
export function SubscriptionScreen(props: SubscriptionScreenProps) {
  const scopeKey = `${props.me.context.tenantId}.${props.me.context.unitId}`;
  return (
    <SubscriptionBoundary scopeKey={scopeKey} heading={PAGE_HEADING}>
      <SessionSubscription key={scopeKey} {...props} />
    </SubscriptionBoundary>
  );
}

function newOwnedQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Nada sobrevive ao vínculo escolhido, nem na memória (RNF02.R6).
        gcTime: 0,
        // Como no painel: uma recusa (4xx) não melhora com nova tentativa.
        retry: (count, error) =>
          !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 3,
      },
    },
  });
}

/**
 * A mesma tela para um vínculo de dono sem unidade ativa (RNF02.R8, DD-55), com um cache só dela.
 * Quem usa monta uma por vínculo (`key`): trocar de vínculo desmonta tudo do anterior.
 */
export function OwnedSubscription({
  membershipId,
  tenantName,
  onChanged,
  onNotFound,
}: {
  membershipId: string;
  tenantName: string;
  onChanged: () => void;
  onNotFound: () => void;
}) {
  const [queryClient] = useState(newOwnedQueryClient);
  const scope = useOwnedSubscriptionScope(membershipId, onNotFound);
  const heading: SubscriptionHeading = {
    title: `Assinatura de ${tenantName}`,
    headingLevel: "h2",
  };
  return (
    <QueryClientProvider client={queryClient}>
      <SubscriptionBoundary scopeKey={membershipId} heading={heading}>
        <SubscriptionPanel scope={scope} heading={heading} onChanged={onChanged} />
      </SubscriptionBoundary>
    </QueryClientProvider>
  );
}
