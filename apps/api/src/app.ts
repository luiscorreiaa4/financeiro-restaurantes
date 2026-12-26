import type { Env } from "@app/config/env";
import Fastify from "fastify";
import { type AuthRoutesDeps, authRoutes } from "./http/auth/auth-routes";
import { type EntriesRoutesDeps, entriesRoutes } from "./http/entries/entries-routes";
import { type ExportsRoutesDeps, exportsRoutes } from "./http/exports/exports-routes";
import { type ImportsRoutesDeps, importsRoutes } from "./http/imports/imports-routes";
import { type InternalRoutesDeps, internalRoutes } from "./http/internal/internal-routes";
import { appOriginOf, originGuard } from "./http/origin-guard";
import { type PanelRoutesDeps, panelRoutes } from "./http/panel/panel-routes";
import { type ProfileRoutesDeps, profileRoutes } from "./http/profile/profile-routes";
import { type RecoveryRoutesDeps, recoveryRoutes } from "./http/recovery/recovery-routes";
import { type ReportsRoutesDeps, reportsRoutes } from "./http/reports/reports-routes";
import {
  type RestrictedSubscriptionDeps,
  restrictedSubscriptionRoutes,
} from "./http/restricted/restricted-subscription-routes";
import {
  type RestrictedUnitsDeps,
  restrictedUnitsRoutes,
} from "./http/restricted/restricted-units-routes";
import { type AccountantsRoutesDeps, accountantsRoutes } from "./http/settings/accountants-routes";
import { type CatalogRoutesDeps, catalogRoutes } from "./http/settings/catalog-routes";
import { type CategoriesRoutesDeps, categoriesRoutes } from "./http/settings/categories-routes";
import { type FeeReapplyRoutesDeps, feeReapplyRoutes } from "./http/settings/fee-reapply-routes";
import { type MembersRoutesDeps, membersRoutes } from "./http/settings/members-routes";
import { type SuppliersRoutesDeps, suppliersRoutes } from "./http/settings/suppliers-routes";
import {
  type SupportAccessRoutesDeps,
  supportAccessRoutes,
} from "./http/settings/support-access-routes";
import { type TaxRoutesDeps, taxRoutes } from "./http/settings/tax-routes";
import { type UnitsRoutesDeps, unitsRoutes } from "./http/settings/units-routes";
import { type SignupRoutesDeps, signupRoutes } from "./http/signup/signup-routes";
import {
  type FullExportRoutesDeps,
  fullExportRoutes,
} from "./http/subscription/full-export-routes";
import {
  type SubscriptionRoutesDeps,
  subscriptionRoutes,
} from "./http/subscription/subscription-routes";
import { type UsageRoutesDeps, usageRoutes } from "./http/usage/usage-routes";
import { type WhatsAppWebhookDeps, whatsappWebhookRoutes } from "./http/webhooks/whatsapp";

export interface AppDeps {
  readonly whatsapp?: WhatsAppWebhookDeps;
  /** Acesso ao painel (Better Auth): `/api/auth/*`. */
  readonly auth?: AuthRoutesDeps;
  /**
   * Autocadastro do dono (F1b): `/api/signup/code`, `/api/signup/verify`, `/api/signup` e
   * `/api/companies` ("Criar outra empresa", com sessão).
   */
  readonly signup?: SignupRoutesDeps;
  /** Recuperação de senha pelo link do e-mail (F1c): `POST /api/recovery/request` e `/reset`, públicas. */
  readonly recovery?: RecoveryRoutesDeps;
  /** Perfil do usuário logado (F1c): `/api/profile*`, nome, senha e sessões. */
  readonly profile?: ProfileRoutesDeps;
  /** Contexto do painel (F2): guards de empresa, unidade e permissão. `GET /api/me`, `POST /api/context` e `GET /api/units`. */
  readonly panel?: PanelRoutesDeps;
  /** Lançamentos do painel (F3a, RF22): `GET /api/entries`, `/api/entries/totals` e `/api/entries/options`. */
  readonly entries?: EntriesRoutesDeps;
  /** Relatórios do dashboard e da DRE (F4, F12, RF27, RF28, RF39): `/api/reports/*`. */
  readonly reports?: ReportsRoutesDeps;
  /** Exportação Excel/CSV (F5, RF29): `/api/exports*`. */
  readonly exports?: ExportsRoutesDeps;
  /** Importação de planilha e XML de NF-e (E14b, RF35): `/api/imports*`. */
  readonly imports?: ImportsRoutesDeps;
  /** Configurações do painel (F6a, RF04): `/api/settings/*`. */
  readonly settings?: UnitsRoutesDeps &
    CatalogRoutesDeps &
    CategoriesRoutesDeps &
    SuppliersRoutesDeps &
    FeeReapplyRoutesDeps &
    MembersRoutesDeps &
    AccountantsRoutesDeps &
    TaxRoutesDeps &
    SupportAccessRoutesDeps;
  /** Reativar unidade no acesso restrito (F6a, DD-33): `/api/restricted/units*`. */
  readonly restricted?: RestrictedUnitsDeps;
  /** Painel interno da equipe (F10a, RF38): `/api/internal/*`. Sem o banco interno fica de fora. */
  readonly internal?: InternalRoutesDeps;
  /** Cota de consultas que o dono vê (F10c, RF21): `/api/usage/queries`. */
  readonly usage?: UsageRoutesDeps;
  /** Assinatura, cotação e faturas do dono (F9, RF37): `/api/subscription*`. */
  readonly subscription?: SubscriptionRoutesDeps;
  /** Pacote integral do dono (F9, RF37.R6): `/api/subscription/exports*`. */
  readonly fullExport?: FullExportRoutesDeps;
  /** Assinatura e pacote do dono sem unidade ativa (F9, DD-55): `/api/restricted/owned*`. */
  readonly restrictedSubscription?: RestrictedSubscriptionDeps;
  /** Destino dos logs; o padrão é stdout. Existe para os testes lerem o que foi registrado. */
  readonly logStream?: { write(line: string): void };
}

export function buildApp(env: Pick<Env, "LOG_LEVEL" | "APP_URL">, deps: AppDeps = {}) {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      ...(deps.logStream ? { stream: deps.logStream } : {}),
      serializers: {
        // Sem a query string: o handshake do webhook leva `hub.verify_token` nela (regra 9).
        req: (request) => ({
          method: request.method,
          url: request.url?.split("?")[0],
          requestId: request.id,
        }),
      },
    },
  });

  // DD-32 item 3: toda escrita exige Origin do painel; só o webhook (assinatura) fica de fora.
  app.addHook("onRequest", originGuard({ appOrigin: appOriginOf(env.APP_URL) }));

  // O 404 padrão do Fastify loga e devolve o endereço inteiro; a query pode levar CNPJ e celular
  // (busca interna) e caixa, barra dupla ou erro de digitação caem aqui (RNF11).
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ code: "not_found" }));

  app.get("/health", async () => ({ status: "ok" }));

  if (deps.whatsapp) app.register(whatsappWebhookRoutes, { deps: deps.whatsapp });
  if (deps.auth) app.register(authRoutes, { deps: deps.auth });
  if (deps.signup) app.register(signupRoutes, { deps: deps.signup });
  if (deps.recovery) app.register(recoveryRoutes, { deps: deps.recovery });
  if (deps.profile) app.register(profileRoutes, { deps: deps.profile });
  if (deps.panel) app.register(panelRoutes, { deps: deps.panel });
  if (deps.entries) app.register(entriesRoutes, { deps: deps.entries });
  if (deps.reports) app.register(reportsRoutes, { deps: deps.reports });
  if (deps.exports) app.register(exportsRoutes, { deps: deps.exports });
  if (deps.imports) app.register(importsRoutes, { deps: deps.imports });
  if (deps.settings) app.register(unitsRoutes, { deps: deps.settings });
  if (deps.settings) app.register(catalogRoutes, { deps: deps.settings });
  if (deps.settings) app.register(categoriesRoutes, { deps: deps.settings });
  if (deps.settings) app.register(suppliersRoutes, { deps: deps.settings });
  if (deps.settings) app.register(feeReapplyRoutes, { deps: deps.settings });
  if (deps.settings) app.register(membersRoutes, { deps: deps.settings });
  if (deps.settings) app.register(accountantsRoutes, { deps: deps.settings });
  if (deps.settings) app.register(taxRoutes, { deps: deps.settings });
  if (deps.settings) app.register(supportAccessRoutes, { deps: deps.settings });
  if (deps.restricted) app.register(restrictedUnitsRoutes, { deps: deps.restricted });
  if (deps.usage) app.register(usageRoutes, { deps: deps.usage });
  if (deps.subscription) app.register(subscriptionRoutes, { deps: deps.subscription });
  if (deps.fullExport) app.register(fullExportRoutes, { deps: deps.fullExport });
  if (deps.restrictedSubscription)
    app.register(restrictedSubscriptionRoutes, { deps: deps.restrictedSubscription });
  if (deps.internal) app.register(internalRoutes, { deps: deps.internal });

  return app;
}
