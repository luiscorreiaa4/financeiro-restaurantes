"use client";

import { type ReactNode, useId } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export type SubscriptionBadgeVariant = "default" | "secondary" | "destructive" | "outline";

export type SubscriptionButtonVariant =
  | "default"
  | "outline"
  | "secondary"
  | "ghost"
  | "destructive"
  | "link";

export type SubscriptionNoticeTone = "neutral" | "warning" | "destructive";

export interface SubscriptionBadgeProps {
  label: string;
  variant?: SubscriptionBadgeVariant;
}

export interface SubscriptionFact {
  id: string;
  label: string;
  value: string;
}

export interface SubscriptionNotice {
  tone: SubscriptionNoticeTone;
  title: string;
  description: string;
}

export interface SubscriptionAction {
  id: string;
  label: string;
  variant?: SubscriptionButtonVariant;
  disabled?: boolean;
  onClick: () => void;
}

export interface SubscriptionPlanAction {
  label: string;
  ariaLabel?: string;
  variant?: SubscriptionButtonVariant;
  disabled?: boolean;
  onSelect: () => void;
}

export interface SubscriptionPlanItem {
  id: string;
  name: string;
  description?: string;
  priceLabel: string;
  billingNote?: string;
  badge?: SubscriptionBadgeProps;
  isCurrent?: boolean;
  details?: readonly SubscriptionFact[];
  action?: SubscriptionPlanAction;
}

export interface SubscriptionPlansSection {
  title: string;
  description?: string;
  items: readonly SubscriptionPlanItem[];
  emptyTitle?: string;
  emptyDescription?: string;
}

export type SubscriptionViewState =
  | {
      status: "loading";
      message: string;
    }
  | {
      status: "empty";
      title: string;
      description: string;
      actionLabel?: string;
      actionDisabled?: boolean;
      onAction?: () => void;
    }
  | {
      status: "unavailable";
      title: string;
      description: string;
      retryLabel?: string;
      retrying?: boolean;
      onRetry?: () => void;
    }
  | {
      status: "error";
      title: string;
      description: string;
      retryLabel: string;
      retrying?: boolean;
      onRetry: () => void;
    }
  | {
      status: "ready";
      summaryTitle: string;
      summaryDescription?: string;
      facts: readonly SubscriptionFact[];
      notice?: SubscriptionNotice;
      actions?: readonly SubscriptionAction[];
      plansSection?: SubscriptionPlansSection;
    };

export interface SubscriptionViewProps {
  title: string;
  description?: string;
  headingLevel?: "h1" | "h2";
  statusBadge?: SubscriptionBadgeProps;
  state: SubscriptionViewState;
  children?: ReactNode;
}

// Alvo de toque de 44 px apenas em tela de toque (apps/web/CLAUDE.md).
const TOUCH_TARGET_CLASS = "pointer-coarse:min-h-11 pointer-coarse:min-w-11";

const NOTICE_TONE_CLASS: Record<SubscriptionNoticeTone, string> = {
  neutral: "border-border bg-muted/40",
  warning: "border-foreground/25 bg-muted/60",
  destructive: "border-destructive/30 bg-destructive/5",
};

export function SubscriptionView({
  title,
  description,
  headingLevel = "h1",
  statusBadge,
  state,
  children,
}: SubscriptionViewProps) {
  const headingId = useId();
  const summaryHeadingId = useId();
  const plansHeadingId = useId();
  const Heading = headingLevel;
  const SubHeading = headingLevel === "h1" ? "h2" : "h3";
  const PlanHeading = headingLevel === "h1" ? "h3" : "h4";

  return (
    <section aria-labelledby={headingId} className="min-w-0 space-y-6">
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <Heading
            id={headingId}
            className="font-heading text-xl leading-tight font-semibold break-words text-foreground"
          >
            {title}
          </Heading>
          {description ? (
            <p className="text-sm break-words text-muted-foreground">{description}</p>
          ) : null}
        </div>
        {statusBadge ? (
          <Badge variant={statusBadge.variant ?? "secondary"}>{statusBadge.label}</Badge>
        ) : null}
      </header>

      {state.status === "loading" ? (
        <Card className="min-w-0">
          <CardContent className="space-y-3 py-2" role="status" aria-busy="true">
            <div className="h-5 w-1/3 animate-pulse rounded bg-muted" aria-hidden="true" />
            <div className="h-4 w-2/3 animate-pulse rounded bg-muted" aria-hidden="true" />
            <div className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-2 lg:grid-cols-3">
              <div className="h-14 animate-pulse rounded-lg bg-muted" aria-hidden="true" />
              <div className="h-14 animate-pulse rounded-lg bg-muted" aria-hidden="true" />
              <div className="h-14 animate-pulse rounded-lg bg-muted" aria-hidden="true" />
            </div>
            <p className="text-sm text-muted-foreground">{state.message}</p>
          </CardContent>
        </Card>
      ) : null}

      {state.status === "empty" ? (
        <Card className="min-w-0">
          <CardContent className="space-y-4 py-2" role="status">
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">{state.title}</p>
              <p className="text-sm break-words text-muted-foreground">{state.description}</p>
            </div>
            {state.onAction && state.actionLabel ? (
              <Button
                type="button"
                className={TOUCH_TARGET_CLASS}
                disabled={state.actionDisabled}
                onClick={state.onAction}
              >
                {state.actionLabel}
              </Button>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {state.status === "unavailable" ? (
        <Card className="min-w-0">
          <CardContent className="space-y-4 py-2" role="status">
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">{state.title}</p>
              <p className="text-sm break-words text-muted-foreground">{state.description}</p>
            </div>
            {state.onRetry && state.retryLabel ? (
              <Button
                type="button"
                variant="outline"
                className={TOUCH_TARGET_CLASS}
                disabled={state.retrying}
                onClick={state.onRetry}
              >
                {state.retryLabel}
              </Button>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {state.status === "error" ? (
        <Card className="min-w-0 ring-destructive/30">
          <CardContent className="space-y-4 py-2" role="alert">
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">{state.title}</p>
              <p className="text-sm break-words text-muted-foreground">{state.description}</p>
            </div>
            <Button
              type="button"
              variant="outline"
              className={TOUCH_TARGET_CLASS}
              disabled={state.retrying}
              onClick={state.onRetry}
            >
              {state.retryLabel}
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {state.status === "ready" ? (
        <div className="min-w-0 space-y-6">
          <Card className="min-w-0">
            <CardHeader className="min-w-0">
              <CardTitle>
                <SubHeading
                  id={summaryHeadingId}
                  className="font-heading text-base leading-snug font-medium"
                >
                  {state.summaryTitle}
                </SubHeading>
              </CardTitle>
              {state.summaryDescription ? (
                <CardDescription className="break-words">
                  {state.summaryDescription}
                </CardDescription>
              ) : null}
            </CardHeader>
            <CardContent className="min-w-0 space-y-4">
              {state.notice ? (
                <div
                  role={state.notice.tone === "destructive" ? "alert" : "note"}
                  className={`rounded-lg border p-3 ${NOTICE_TONE_CLASS[state.notice.tone]}`}
                >
                  <p className="text-sm font-medium text-foreground">{state.notice.title}</p>
                  <p
                    className={`mt-0.5 text-sm break-words ${
                      // O cinza não dá 4,5:1 sobre o fundo avermelhado (RNF09.R3).
                      state.notice.tone === "destructive"
                        ? "text-foreground"
                        : "text-muted-foreground"
                    }`}
                  >
                    {state.notice.description}
                  </p>
                </div>
              ) : null}
              {state.facts.length > 0 ? (
                <dl
                  aria-labelledby={summaryHeadingId}
                  className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
                >
                  {state.facts.map((fact) => (
                    <div
                      key={fact.id}
                      className="min-w-0 rounded-lg border border-border bg-muted/20 p-3"
                    >
                      <dt className="text-xs font-medium text-muted-foreground">{fact.label}</dt>
                      <dd className="mt-1 text-sm font-medium break-words text-foreground">
                        {fact.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </CardContent>
            {state.actions && state.actions.length > 0 ? (
              <CardFooter className="flex flex-wrap gap-2">
                {state.actions.map((action) => (
                  <Button
                    key={action.id}
                    type="button"
                    variant={action.variant ?? "outline"}
                    className={TOUCH_TARGET_CLASS}
                    disabled={action.disabled}
                    onClick={action.onClick}
                  >
                    {action.label}
                  </Button>
                ))}
              </CardFooter>
            ) : null}
          </Card>

          {state.plansSection ? (
            <section aria-labelledby={plansHeadingId} className="min-w-0 space-y-4">
              <div className="min-w-0 space-y-1">
                <SubHeading
                  id={plansHeadingId}
                  className="font-heading text-base leading-snug font-medium text-foreground"
                >
                  {state.plansSection.title}
                </SubHeading>
                {state.plansSection.description ? (
                  <p className="text-sm break-words text-muted-foreground">
                    {state.plansSection.description}
                  </p>
                ) : null}
              </div>

              {state.plansSection.items.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-4">
                  <p className="text-sm font-medium text-foreground">
                    {state.plansSection.emptyTitle ?? "Nenhum plano disponível"}
                  </p>
                  <p className="mt-1 text-sm break-words text-muted-foreground">
                    {state.plansSection.emptyDescription ??
                      "Não há opções de plano disponíveis neste momento."}
                  </p>
                </div>
              ) : (
                <ul
                  aria-labelledby={plansHeadingId}
                  className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"
                >
                  {state.plansSection.items.map((plan) => (
                    <li
                      key={plan.id}
                      aria-current={plan.isCurrent ? "true" : undefined}
                      className="min-w-0"
                    >
                      <Card
                        className={
                          plan.isCurrent
                            ? "h-full min-w-0 ring-2 ring-primary/40"
                            : "h-full min-w-0"
                        }
                      >
                        <CardHeader className="min-w-0">
                          <CardTitle>
                            <PlanHeading className="font-heading text-base leading-snug font-medium break-words">
                              {plan.name}
                            </PlanHeading>
                          </CardTitle>
                          {plan.badge ? (
                            <CardAction>
                              <Badge variant={plan.badge.variant ?? "secondary"}>
                                {plan.badge.label}
                              </Badge>
                            </CardAction>
                          ) : null}
                          {plan.description ? (
                            <CardDescription className="break-words">
                              {plan.description}
                            </CardDescription>
                          ) : null}
                        </CardHeader>
                        <CardContent className="min-w-0 flex-1 space-y-4">
                          <div className="space-y-0.5">
                            <p className="text-xl font-semibold tabular-nums break-words text-foreground">
                              {plan.priceLabel}
                            </p>
                            {plan.billingNote ? (
                              <p className="text-xs break-words text-muted-foreground">
                                {plan.billingNote}
                              </p>
                            ) : null}
                          </div>
                          {plan.details && plan.details.length > 0 ? (
                            <dl className="space-y-2 border-t border-border pt-3 text-sm">
                              {plan.details.map((detail) => (
                                <div key={detail.id} className="space-y-0.5">
                                  <dt className="text-xs text-muted-foreground">{detail.label}</dt>
                                  <dd className="break-words text-foreground">{detail.value}</dd>
                                </div>
                              ))}
                            </dl>
                          ) : null}
                        </CardContent>
                        {plan.action ? (
                          <CardFooter>
                            <Button
                              type="button"
                              variant={plan.action.variant ?? "default"}
                              className={`w-full ${TOUCH_TARGET_CLASS}`}
                              aria-label={plan.action.ariaLabel}
                              disabled={plan.action.disabled}
                              onClick={plan.action.onSelect}
                            >
                              {plan.action.label}
                            </Button>
                          </CardFooter>
                        ) : null}
                      </Card>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : null}
        </div>
      ) : null}

      {children}
    </section>
  );
}
