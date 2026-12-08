import { z } from "zod";
import type { NfeReadError } from "../fiscal/nfe";
import type { NfeRecipientError } from "../fiscal/nfe-recipient";
import type { RowErrorCode } from "../imports/interpret-row";
import { ColumnMappingSchema } from "../imports/mapping";
import {
  IMPORT_DECISIONS,
  IMPORT_DIRECTIONS,
  IMPORT_KINDS,
  IMPORT_MAPPING_SOURCES,
  IMPORT_MATCH_KINDS,
  IMPORT_ROW_STATUSES,
  IMPORT_SOURCES,
  IMPORT_STATUSES,
} from "../imports/types";
import { businessDateSchema, ENTRY_FLAGS, idSchema, timestampSchema } from "./entries";

// Contrato da importação do painel (RF35, DD-48): só Zod e tipos.

// As listas repetem uniões do domínio; a checagem de tipo quebra se uma delas ganhar um valor.
type Exhaustive<Union, Listed extends Union> = [Union] extends [Listed] ? true : never;

export const IMPORT_ROW_ERROR_CODES = [
  "invalid_date",
  "empty_amount",
  "zero_amount",
  "invalid_amount",
  "invalid_orders",
  "orders_on_expense",
  "mixed_sign",
  "fee_exceeds_amount",
  "sales_channel_required",
  "category_not_allowed",
  "match_lost",
] as const satisfies readonly RowErrorCode[];

/** Recusas do XML de NF-e (as do arquivo, as do destinatário e as da gravação). */
export const NFE_IMPORT_ERROR_CODES = [
  "not_nfe",
  "invalid_access_key",
  "invalid_amount",
  "no_items",
  "too_many_items",
  "unsupported_purpose",
  "outgoing",
  "not_authorized",
  "recipient_mismatch",
  "unit_not_accessible",
  "xml_invalid",
  "xml_doctype",
  "nfe_duplicate",
  "alphanumeric_key",
  "unit_inactive",
  "category_not_allowed",
] as const;

/**
 * Códigos de `imports.error_code`. `mapping_needed` não é falha (o lote aguarda a pessoa mapear
 * as colunas); `queue_unavailable` é de quem enfileira.
 */
export const IMPORT_ERROR_CODES = [
  "mapping_needed",
  "not_allowed",
  "file_not_found",
  "xlsx_invalid",
  "xlsx_too_large",
  "ofx_invalid",
  "empty_file",
  "too_many_rows",
  "job_failed",
  "queue_unavailable",
  ...NFE_IMPORT_ERROR_CODES,
] as const;

const _rowErrors: Exhaustive<RowErrorCode, (typeof IMPORT_ROW_ERROR_CODES)[number]> = true;
const _nfeRead: Exhaustive<
  NfeReadError | NfeRecipientError,
  Extract<(typeof NFE_IMPORT_ERROR_CODES)[number], NfeReadError | NfeRecipientError>
> = true;
void [_rowErrors, _nfeRead];

export type ImportErrorCode = (typeof IMPORT_ERROR_CODES)[number];

/** Tipos em que a pessoa mapeia colunas (o extrato só quando é CSV; o OFX não tem colunas). */
export const IMPORT_MAPPABLE_KINDS = [
  "spreadsheet_entries",
  "sales_report",
  "bank_statement",
] as const;

export const IMPORT_FILE_NAME_MAX = 200;
/** Linhas por página em `GET /api/imports/:id/rows`. */
export const IMPORT_ROWS_PAGE = 50;
/** Linhas e problemas que o resumo já traz. */
export const IMPORT_PREVIEW_ROWS = 20;

const count = z.int().min(0);
const version = z.int().min(1);

/** Só o nome: sem caminho nem caractere de controle. Nunca compõe caminho de arquivo. */
const fileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(IMPORT_FILE_NAME_MAX)
  .refine((name) => !/[\p{Cc}/\\]/u.test(name) && name !== "." && name !== "..", {
    message: "invalid_file_name",
  });

export const importUploadQuerySchema = z
  .object({ kind: z.enum(IMPORT_KINDS), unitId: idSchema, fileName: fileNameSchema })
  .strict();

export const importListQuerySchema = z.object({ cursor: idSchema.optional() }).strict();

export const importRowsQuerySchema = z
  .object({
    status: z.enum(IMPORT_ROW_STATUSES).optional(),
    cursor: z.coerce.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

export const importMappingBodySchema = z
  .object({
    mapping: ColumnMappingSchema,
    kind: z.enum(IMPORT_MAPPABLE_KINDS).optional(),
    expectedVersion: version,
  })
  .strict();

/** `entryId`: o lançamento escolhido, só (e sempre) com `reconcile` (RF35.Obs5). */
export const importDecisionBodySchema = z
  .object({ decision: z.enum(IMPORT_DECISIONS), entryId: idSchema.optional() })
  .strict()
  .refine((body) => (body.decision === "reconcile") === (body.entryId !== undefined), {
    message: "entry_id_only_with_reconcile",
  });

export const importConfirmBodySchema = z.object({ expectedVersion: version }).strict();

export const importItemSchema = z
  .object({
    id: idSchema,
    unitId: idSchema,
    unitName: z.string(),
    kind: z.enum(IMPORT_KINDS),
    status: z.enum(IMPORT_STATUSES),
    source: z.enum(IMPORT_SOURCES),
    fileName: z.string(),
    fileSize: count,
    mapping: ColumnMappingSchema.nullable(),
    mappingSource: z.enum(IMPORT_MAPPING_SOURCES).nullable(),
    rowCount: count,
    importedCount: count,
    duplicateCount: count,
    errorCount: count,
    errorCode: z.enum(IMPORT_ERROR_CODES).nullable(),
    version,
    createdBy: z.object({ id: idSchema, name: z.string() }).strict(),
    createdAt: timestampSchema,
    confirmedAt: timestampSchema.nullable(),
    completedAt: timestampSchema.nullable(),
    undoneAt: timestampSchema.nullable(),
    /** Falso: só contagens (o arquivo pode trazer folha). */
    canSeeRows: z.boolean(),
  })
  .strict()
  .refine((item) => item.canSeeRows || item.mapping === null, {
    message: "restricted_with_mapping",
  });

export const importRowSchema = z
  .object({
    position: count,
    cells: z.array(z.string()),
    occurredOn: businessDateSchema.nullable(),
    description: z.string(),
    amountCents: z.int().nullable(),
    direction: z.enum(IMPORT_DIRECTIONS).nullable(),
    categoryName: z.string().nullable(),
    paymentMethodName: z.string().nullable(),
    salesChannelName: z.string().nullable(),
    supplierName: z.string().nullable(),
    orders: z.int().nullable(),
    paidOn: businessDateSchema.nullable(),
    status: z.enum(IMPORT_ROW_STATUSES),
    errorCode: z.enum(IMPORT_ROW_ERROR_CODES).nullable(),
    decision: z.enum(IMPORT_DECISIONS),
    flags: z.array(z.enum(ENTRY_FLAGS)),
    /** Conciliação do extrato (RF35.Obs5): o casado e como casou, ou os candidatos. */
    matchEntryId: idSchema.nullable(),
    matchKind: z.enum(IMPORT_MATCH_KINDS).nullable(),
    candidateEntryIds: z.array(idSchema),
  })
  .strict();

export const importListResponseSchema = z
  .object({ items: z.array(importItemSchema), nextCursor: idSchema.nullable() })
  .strict();

export const importDetailResponseSchema = z
  .object({
    item: importItemSchema,
    /** O que vai ser importado, por mês e direção (centavos somados no banco). */
    totals: z.array(
      z
        .object({
          month: z.string().regex(/^\d{4}-\d{2}$/),
          direction: z.enum(IMPORT_DIRECTIONS),
          count,
          totalCents: z.int(),
        })
        .strict(),
    ),
    problems: z.array(importRowSchema).max(IMPORT_PREVIEW_ROWS),
    rows: z.array(importRowSchema).max(IMPORT_PREVIEW_ROWS),
    /** Cabeçalho e amostra do arquivo, para mapear as colunas à mão. */
    file: z
      .object({
        headerRow: count,
        header: z.array(z.string()),
        sample: z.array(z.array(z.string())),
      })
      .strict()
      .nullable(),
    /**
     * Outro lote do mesmo arquivo: concluído, ou ainda por confirmar ou gravando (sem
     * `completedAt`). `importId` nulo se fora do acesso.
     */
    previousSameFile: z
      .object({
        importId: idSchema.nullable(),
        status: z.enum(["completed", "awaiting_confirmation", "importing"]),
        completedAt: timestampSchema.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine(
    (detail) =>
      detail.item.canSeeRows ||
      (detail.totals.length === 0 &&
        detail.problems.length === 0 &&
        detail.rows.length === 0 &&
        detail.file === null),
    { message: "restricted_with_content" },
  );

export const importRowsResponseSchema = z
  .object({ rows: z.array(importRowSchema), nextCursor: count.nullable() })
  .strict();

export const importResponseSchema = z.object({ item: importItemSchema }).strict();

export const importUploadResponseSchema = z
  .object({
    item: importItemSchema,
    /** XML lançado numa empresa sem nenhum CNPJ cadastrado: a tela avisa. */
    missingCnpj: z.boolean(),
  })
  .strict();

export const importUndoResponseSchema = z
  .object({ item: importItemSchema, removed: count })
  .strict();

/** XML recusado: o código e o lote, que ficou `failed`. */
export const importNfeRefusalSchema = z
  .object({
    code: z.enum(NFE_IMPORT_ERROR_CODES),
    item: importItemSchema,
    /** Só em `nfe_duplicate`: quando e por quem a nota foi registrada. */
    registeredAt: timestampSchema.optional(),
    registeredBy: z.string().optional(),
  })
  .strict();

export type ImportItem = z.infer<typeof importItemSchema>;
export type ImportRowItem = z.infer<typeof importRowSchema>;
export type ImportUploadQuery = z.infer<typeof importUploadQuerySchema>;
export type ImportMappingBody = z.infer<typeof importMappingBodySchema>;
export type ImportDecisionBody = z.infer<typeof importDecisionBodySchema>;
export type ImportConfirmBody = z.infer<typeof importConfirmBodySchema>;
export type ImportListResponse = z.infer<typeof importListResponseSchema>;
export type ImportDetailResponse = z.infer<typeof importDetailResponseSchema>;
export type ImportRowsResponse = z.infer<typeof importRowsResponseSchema>;
export type ImportResponse = z.infer<typeof importResponseSchema>;
export type ImportUploadResponse = z.infer<typeof importUploadResponseSchema>;
export type ImportUndoResponse = z.infer<typeof importUndoResponseSchema>;
export type ImportNfeRefusal = z.infer<typeof importNfeRefusalSchema>;
