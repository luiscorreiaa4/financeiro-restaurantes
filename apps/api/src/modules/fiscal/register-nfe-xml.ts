import {
  type Actor,
  type AiUsageRecord,
  buildDrafts,
  type CatalogSnapshot,
  type Clock,
  can,
  checkNfeRecipient,
  comparableCnpj,
  createEntry,
  type Entry,
  type EntryStore,
  err,
  type ItemCategorizer,
  type NfeReadError,
  type NfeRecipientError,
  normalizeName,
  ok,
  type PanelWriteProof,
  planNfeEntries,
  RECENT_WINDOW_MS,
  type RecentEntry,
  type Result,
  readNfe,
  resolveSupplierByDocument,
} from "@app/core";
import { isUniqueViolation } from "@app/db";
import { parseXml } from "../../infra/xml/parse-xml";

const FISCAL_KEY_UNIQUE = "fiscal_documents_tenant_key_unique";
const SUPPLIER_DOCUMENT_UNIQUE = "suppliers_tenant_document_unique";
const FALLBACK_CATEGORY = "Outras despesas";

/**
 * Dois jobs criaram o mesmo fornecedor por CNPJ ao mesmo tempo. O erro do banco traz o CNPJ na
 * mensagem e o pg-boss guarda a mensagem do job que falhou: por isso só `code` e `constraint`
 * sobem (sem `cause`). A tentativa seguinte já enxerga o fornecedor criado.
 */
export class SupplierDocumentConflictError extends Error {
  readonly code = "23505";
  readonly constraint = SUPPLIER_DOCUMENT_UNIQUE;
  constructor() {
    super("conflito de CNPJ de fornecedor entre duas gravações simultâneas");
    this.name = "SupplierDocumentConflictError";
  }
}

export interface RegisterNfeDeps {
  readonly store: EntryStore;
  /** Sem categorizador (ou com falha da IA), todos os itens vão para "Outras despesas". */
  readonly itemCategorizer: ItemCategorizer | null;
  /**
   * Consultada na última espera antes de cada chamada do categorizador (canal, RF37.Obs3).
   * `beforeRefusal` mede o que já foi gasto. O painel não a passa: a autorização dele é a da
   * própria requisição.
   */
  readonly aiAllowed?: (beforeRefusal?: () => Promise<void>) => Promise<boolean>;
  readonly clock: Clock;
  /** UUID v7. */
  readonly newId: () => string;
  /**
   * Candidatos ao sinal de duplicidade no recorte de quem envia (painel, RF06.R3). Sem isto, os
   * lançamentos recentes da empresa (canal).
   */
  readonly findRecent?: (since: Date) => Promise<readonly RecentEntry[]>;
}

/** Quem envia a nota: o usuário, o que o papel permite e as unidades a que tem acesso. */
export interface NfeActor {
  readonly userId: string;
  readonly actor: Actor;
  readonly unitIds: readonly string[];
}

export type RegisterNfeInput = {
  readonly tenantId: string;
  readonly actor: NfeActor;
  /** Unidade atual de quem enviou (já escolhida por `pickUnit`). */
  readonly senderUnitId: string;
  readonly bytes: Uint8Array;
  /** Chave do arquivo no `MediaStore`, guardada no documento fiscal. */
  readonly fileKey: string;
  readonly origin:
    | { readonly kind: "inbound"; readonly inboundMessageId: string }
    | { readonly kind: "import"; readonly importId: string };
  readonly channel: "whatsapp" | "import";
  /** Guarda definitiva na gravação quando a origem é o painel. */
  readonly panelWrite?: PanelWriteProof;
};

export type RegisterNfeErrorCode =
  | NfeReadError
  | NfeRecipientError
  | "xml_invalid"
  | "xml_doctype"
  | "nfe_duplicate"
  /** Chave com letras (CNPJ alfanumérico, NT 2025.001): ainda não aceita (F1b-17). */
  | "alphanumeric_key"
  | "unit_inactive"
  | "category_not_allowed"
  /** `aiAllowed` negou (só no canal): nada foi gravado e a pessoa já foi avisada. */
  | "ai_not_allowed";

export interface RegisterNfeError {
  readonly code: RegisterNfeErrorCode;
  readonly registeredAt?: Date;
  readonly userName?: string;
}

const fail = (code: RegisterNfeErrorCode) => err<RegisterNfeError>({ code });

/** A chave do `Id` tem letras? (só olha o formato; não valida a nota). */
function keyHasLetters(tree: unknown): boolean {
  const node = (value: unknown, key: string): unknown =>
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  const root = node(tree, "nfeProc") ?? tree;
  const id = node(node(node(root, "NFe"), "infNFe"), "@_Id");
  return typeof id === "string" && /^NFe[0-9A-Z]{44}$/.test(id) && /[A-Z]/.test(id.slice(3));
}

/** Folhas de despesa ativas e não sensíveis; sem situação ou flag conhecidos, fica de fora. */
function categorizableLeaves(catalog: CatalogSnapshot): string[] {
  const parents = new Set(
    catalog.categories.flatMap((category) => (category.parentId ? [category.parentId] : [])),
  );
  return catalog.categories
    .filter(
      (category) =>
        category.kind === "expense" &&
        (category.status === undefined || category.status === "active") &&
        category.isSensitive === false &&
        !parents.has(category.id) &&
        normalizeName(category.name) !== normalizeName(FALLBACK_CATEGORY),
    )
    .map((category) => category.name);
}

/**
 * XML de NF-e vira lançamentos (E14a, DD-48, RF31). Caso de uso compartilhado com o painel (E14b):
 * quem chama baixa e guarda o arquivo; aqui lê, confere, categoriza e grava tudo em uma transação.
 * A IA só escolhe categoria de item pela descrição e NCM; valores, datas e somas vêm do XML.
 * Não loga nada da nota (CNPJ, nomes, descrições, valores).
 */
export async function registerNfeXml(
  deps: RegisterNfeDeps,
  input: RegisterNfeInput,
): Promise<
  Result<{ entries: readonly Entry[]; missingCnpj: boolean; issuerName: string }, RegisterNfeError>
> {
  const { store, clock } = deps;
  const { tenantId, actor } = input;
  const { origin } = input;
  const inboundMessageId = origin.kind === "inbound" ? origin.inboundMessageId : null;

  const tree = parseXml(input.bytes);
  if (!tree.ok) return fail(tree.error.code);
  const read = readNfe(tree.value);
  if (!read.ok) {
    return fail(
      read.error.code === "invalid_access_key" && keyHasLetters(tree.value)
        ? "alphanumeric_key"
        : read.error.code,
    );
  }
  const nfe = read.value;

  const catalog = await store.loadCatalog(tenantId);
  const recipient = checkNfeRecipient({
    nfe,
    tenantCnpj: catalog.tenantCnpj,
    units: catalog.units,
    senderUnitId: input.senderUnitId,
    senderUnitIds: actor.unitIds,
  });
  if (!recipient.ok) return fail(recipient.error.code);
  const { unitId, missingCnpj } = recipient.value;
  // Unidade inativa não recebe lançamento (RF04.R5).
  const unit = catalog.units.find((candidate) => candidate.id === unitId);
  if (unit === undefined || unit.status !== "active") return fail("unit_inactive");

  const duplicate = await store.findFiscalDocument(tenantId, nfe.accessKey);
  if (duplicate) {
    return err({ code: "nfe_duplicate", ...duplicate });
  }

  // Categorização: só descrição e NCM saem daqui, nunca valores. Falha da IA = sem categoria.
  const usage: AiUsageRecord[] = [];
  const recordUsage = () =>
    usage.length > 0
      ? store.recordAiUsage({ tenantId, inboundMessageId, usage })
      : Promise.resolve();
  const { aiAllowed } = deps;
  const allowed = categorizableLeaves(catalog);
  let categoryNames: (string | null)[] = nfe.items.map(() => null);
  if (deps.itemCategorizer && allowed.length > 0) {
    const request: Parameters<ItemCategorizer["categorize"]>[0] = {
      kind: "expense",
      items: nfe.items.map((item) => ({ description: item.description, ncm: item.ncm })),
      categories: allowed,
      onUsage: (record) => usage.push(record),
      ...(aiAllowed ? { mayCallAgain: () => aiAllowed(recordUsage) } : {}),
    };
    if (aiAllowed && !(await aiAllowed())) return fail("ai_not_allowed");
    const categorized = await deps.itemCategorizer.categorize(request);
    if (!categorized.ok && categorized.error.code === "ai_call_denied") {
      return fail("ai_not_allowed");
    }
    if (categorized.ok && categorized.value.length === nfe.items.length) {
      const byKey = new Map(allowed.map((name) => [normalizeName(name), name]));
      categoryNames = categorized.value.map((name) =>
        name === null ? null : (byKey.get(normalizeName(name)) ?? null),
      );
    }
  }

  const ready = planNfeEntries({ nfe, categoryNames, catalog });
  const supplier = resolveSupplierByDocument(catalog, nfe.issuer);
  const document = comparableCnpj(nfe.issuer.cnpj) ?? nfe.issuer.cnpj;
  const since = new Date(clock.now().getTime() - RECENT_WINDOW_MS);
  const recent = deps.findRecent
    ? await deps.findRecent(since)
    : await store.findRecentEntries(tenantId, since);
  const plan = buildDrafts(ready, {
    catalog,
    unitId,
    inboundMessageId,
    recent,
    newId: deps.newId,
  });

  const sensitive = (categoryId: string | null) => {
    if (categoryId === null) return false;
    const category = catalog.categories.find((item) => item.id === categoryId);
    return category === undefined || category.isSensitive !== false;
  };
  if (
    plan.drafts.some(
      ({ draft }) =>
        !can(actor.actor, "entry:create", {
          unitId,
          categoryIsSensitive: sensitive(draft.categoryId),
        }),
    )
  ) {
    await recordUsage();
    return fail("category_not_allowed");
  }

  const now = clock.now();
  const changes = plan.drafts.map(({ position, draft }) => {
    // O fornecedor achado pelo CNPJ vale mesmo que um homônimo apareça na busca por nome.
    const pinned =
      supplier.kind === "existing" ? { ...draft, supplierId: supplier.supplierId } : draft;
    const created = createEntry(pinned, {
      id: deps.newId(),
      tenantId,
      actorId: actor.userId,
      channel: input.channel,
      at: now,
    });
    if (!created.ok) throw new Error(`lançamento recusado pelo domínio: ${created.error.code}`);
    return { position, change: created.value };
  });

  try {
    await store.register({
      tenantId,
      userId: actor.userId,
      inboundMessageId,
      clock,
      ...(input.panelWrite ? { panelWrite: input.panelWrite } : {}),
      ...(origin.kind === "import" ? { importId: origin.importId } : {}),
      entries: changes,
      newSuppliers:
        supplier.kind === "new"
          ? plan.newSuppliers.map((created) => ({ ...created, document }))
          : [],
      ...(supplier.kind === "existing" && supplier.setDocument
        ? { supplierDocuments: [{ supplierId: supplier.supplierId, document }] }
        : {}),
      usage,
      fiscalDocument: {
        id: deps.newId(),
        accessKey: nfe.accessKey,
        source: "nfe_xml",
        needsRecheck: false,
        details: {
          issuerCnpj: document,
          issuedOn: nfe.issuedOn,
          totalCents: nfe.totalCents,
          items: nfe.items,
          installments: nfe.installments,
          fileKey: input.fileKey,
        },
      },
    });
  } catch (error) {
    // Dois jobs da mesma nota: a chave única decide, a transação perdedora some inteira.
    // A gravação inteira foi desfeita: o custo da IA já aconteceu e fica registrado.
    await recordUsage().catch(() => undefined); // não esconde o erro original
    if (isUniqueViolation(error, SUPPLIER_DOCUMENT_UNIQUE))
      throw new SupplierDocumentConflictError();
    if (!isUniqueViolation(error, FISCAL_KEY_UNIQUE)) throw error;
    const winner = await store.findFiscalDocument(tenantId, nfe.accessKey);
    if (!winner) throw error;
    return err({ code: "nfe_duplicate", ...winner });
  }
  return ok({
    entries: changes.map(({ change }) => change.entry),
    missingCnpj,
    issuerName: nfe.issuer.name,
  });
}
