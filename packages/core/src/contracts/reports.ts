import { z } from "zod";
import { businessDateSchema, queryList } from "./entries";
import { COMPARISON_KINDS, periodWithinLimit } from "./period";

// Contrato da API de relatórios do dashboard (F4, RF27): só Zod e tipos. Dinheiro em
// centavos inteiros e percentual em décimos de ponto percentual (RNF13, DD-38).

const idSchema = z.uuid();

/** Intervalo de datas de negócio, com `from <= to`. */
export const periodSchema = z
  .object({ from: businessDateSchema, to: businessDateSchema })
  .strict()
  .refine((period) => period.from <= period.to, { path: ["to"], message: "period_inverted" });

export const indicatorSchema = z
  .object({
    value: z.int().nullable(),
    previous: z.int().nullable(),
    changePermille: z.int().nullable(),
    direction: z.enum(["up", "down", "flat"]).nullable(),
  })
  .strict();

// Estimativa de imposto (RF39). A F12b troca o schema aqui e o resumo e a DRE o acompanham.
const estimatedTaxSchema = z
  .object({ amountCents: z.int(), revenueSharePermille: z.int().nullable() })
  .strict();

export const dashboardSummarySchema = z
  .object({
    period: periodSchema,
    comparison: z
      .object({ kind: z.enum(["previous_period", "previous_year"]), period: periodSchema })
      .strict()
      .nullable(),
    isEmpty: z.boolean(),
    ticketCoveragePermille: z.int().nullable(),
    indicators: z
      .object({
        grossRevenue: indicatorSchema,
        deductions: indicatorSchema,
        netRevenue: indicatorSchema,
        operatingExpenses: indicatorSchema,
        result: indicatorSchema,
        investments: indicatorSchema,
        margin: indicatorSchema,
        cmvRatio: indicatorSchema,
        // A chave só existe para quem vê folha (RF27.R5, CA02).
        payrollRatio: indicatorSchema.optional(),
        averageTicket: indicatorSchema,
        breakEven: indicatorSchema,
      })
      .strict(),
    estimatedTax: estimatedTaxSchema.optional(),
  })
  .strict();

function checkPeriod(query: { from: string; to: string }, ctx: z.RefinementCtx): void {
  // Data inválida já tem o seu erro; as checagens do objeto rodam mesmo assim.
  if (!businessDateSchema.safeParse(query.from).success) return;
  if (!businessDateSchema.safeParse(query.to).success) return;
  if (query.from > query.to) {
    ctx.addIssue({ code: "custom", path: ["to"], message: "period_inverted" });
  } else if (!periodWithinLimit(query.from, query.to)) {
    ctx.addIssue({ code: "custom", path: ["to"], message: "period_too_long" });
  }
}

export const reportQuerySchema = z
  .object({
    from: businessDateSchema,
    to: businessDateSchema,
    unitIds: queryList(idSchema),
    compare: z.enum(COMPARISON_KINDS).default("previous_period"),
  })
  .superRefine(checkPeriod);

export const monthlyQuerySchema = z.object({
  to: businessDateSchema,
  unitIds: queryList(idSchema),
});

export const monthlyReportSchema = z
  .object({
    months: z
      .array(
        z
          .object({
            month: z.string().regex(/^\d{4}-\d{2}$/),
            revenueCents: z.int(),
            expenseCents: z.int(),
            resultCents: z.int(),
          })
          .strict(),
      )
      .length(6),
  })
  .strict();

export const BREAKDOWN_DIMENSIONS = ["category", "sales_channel", "payment_method"] as const;

export const breakdownQuerySchema = z
  .object({
    from: businessDateSchema,
    to: businessDateSchema,
    unitIds: queryList(idSchema),
    by: z.enum(BREAKDOWN_DIMENSIONS),
  })
  .superRefine(checkPeriod);

export const breakdownReportSchema = z
  .object({
    by: z.enum(BREAKDOWN_DIMENSIONS),
    totalCents: z.int(),
    items: z.array(
      z
        .object({
          key: z.string(),
          label: z.string(),
          amountCents: z.int(),
          sharePermille: z.int().nullable(),
        })
        .strict(),
    ),
  })
  .strict();

// DRE gerencial (RF28, F12). Nenhum campo carrega nome de categoria restrita (DD-41).
const dreChangeSchema = z
  .object({
    changePermille: z.int().nullable(),
    direction: z.enum(["up", "down", "flat"]).nullable(),
  })
  .strict();

export interface DreLine {
  key: string;
  label: string;
  kind: "line" | "subtotal" | "informative" | "restricted";
  level: 0 | 1;
  amountCents: number;
  revenueSharePermille: number | null;
  previousAmountCents: number | null;
  change: { changePermille: number | null; direction: "up" | "down" | "flat" | null };
  children?: DreLine[] | undefined;
}

/** Rótulos fixos das linhas restritas (RF28.Obs4, DD-41): o contrato recusa qualquer outro texto. */
export const DRE_RESTRICTED_PAYROLL_LABEL = "Pessoal (restrito)";
export const DRE_RESTRICTED_DEDUCTION_LABEL = "Dedução (restrita)";

const DRE_MONTH_REGEX = /^(19|20)\d{2}-(0[1-9]|1[0-2])$/;

export const dreLineSchema: z.ZodType<DreLine> = z.lazy(() =>
  z
    .object({
      key: z.string(),
      label: z.string(),
      kind: z.enum(["line", "subtotal", "informative", "restricted"]),
      level: z.union([z.literal(0), z.literal(1)]),
      amountCents: z.int(),
      revenueSharePermille: z.int().nullable(),
      previousAmountCents: z.int().nullable(),
      change: dreChangeSchema,
      children: z.array(dreLineSchema).optional(),
    })
    .strict()
    .superRefine((line, ctx) => {
      if (line.kind === "restricted") {
        if (line.children !== undefined) {
          ctx.addIssue({ code: "custom", path: ["children"], message: "restricted_has_children" });
        }
        if (
          line.label !== DRE_RESTRICTED_PAYROLL_LABEL &&
          line.label !== DRE_RESTRICTED_DEDUCTION_LABEL
        ) {
          ctx.addIssue({ code: "custom", path: ["label"], message: "restricted_label" });
        }
      }
      if (line.children !== undefined) {
        if (line.level !== 0) {
          ctx.addIssue({ code: "custom", path: ["children"], message: "children_only_level_0" });
        }
        if (line.children.some((child) => child.level !== 1)) {
          ctx.addIssue({ code: "custom", path: ["children"], message: "child_level_1" });
        }
      }
    }),
);

export const DRE_DETAILS = ["groups", "categories"] as const;

export const dreReportSchema = z
  .object({
    month: z.string().regex(DRE_MONTH_REGEX),
    detail: z.enum(DRE_DETAILS),
    isEmpty: z.boolean(),
    lines: z.array(dreLineSchema),
    recurringMissing: z.array(
      z
        .object({ label: z.string(), restricted: z.boolean() })
        .strict()
        .refine((item) => !item.restricted || item.label === DRE_RESTRICTED_PAYROLL_LABEL, {
          path: ["label"],
          message: "restricted_label",
        }),
    ),
    // Só existe com o RF39 ligado; a chave some quando desligado (RF39.CA01).
    estimatedTax: estimatedTaxSchema.optional(),
  })
  .strict();

export const dreQuerySchema = z
  .object({
    month: z.string().regex(DRE_MONTH_REGEX),
    unitIds: queryList(idSchema),
    detail: z.enum(DRE_DETAILS).default("groups"),
  })
  .strict();

export type DreReport = z.infer<typeof dreReportSchema>;
export type DreDetail = (typeof DRE_DETAILS)[number];
export type DreQuery = z.infer<typeof dreQuerySchema>;

export type Indicator = z.infer<typeof indicatorSchema>;
export type DashboardSummary = z.infer<typeof dashboardSummarySchema>;
export type MonthlyReport = z.infer<typeof monthlyReportSchema>;
export type BreakdownReport = z.infer<typeof breakdownReportSchema>;
export type BreakdownDimension = (typeof BREAKDOWN_DIMENSIONS)[number];
export type ReportQuery = z.infer<typeof reportQuerySchema>;
export type MonthlyQuery = z.infer<typeof monthlyQuerySchema>;
export type BreakdownQuery = z.infer<typeof breakdownQuerySchema>;
