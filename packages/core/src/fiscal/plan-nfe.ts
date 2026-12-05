import type { CatalogSnapshot } from "../entry/catalog";
import { groupReceiptEntries } from "../entry/group-receipt";
import { type EntryFlag, type ReadyEntry, sanitizeDescription } from "../entry/interpret";
import { resolveSupplierByDocument } from "../entry/supplier-document";
import { type Money, money } from "../money";
import type { PaymentMethodType } from "../registry/catalog-types";
import type { NfeDocument } from "./nfe";

/** tPag da NF-e → tipo da forma de pagamento da empresa (E14a). Outros códigos: sem forma. */
export const NFE_PAYMENT_TYPES: Readonly<Record<string, PaymentMethodType>> = {
  "01": "cash",
  "03": "credit",
  "04": "debit",
  "15": "boleto",
  "16": "transfer",
  "17": "pix",
};

const FALLBACK_CATEGORY = "Outras despesas";

const asMoney = (cents: number): Money => {
  const result = money(cents);
  if (!result.ok) throw new Error("valor de item fora do domínio"); // readNfe já garante inteiro seguro >= 0
  return result.value;
};

/** Nome da única forma ativa do tipo, quando há um só `detPag` mapeado e exatamente uma forma. */
function paymentHint(nfe: NfeDocument, catalog: CatalogSnapshot): string | null {
  if (nfe.paymentTypes.length !== 1) return null;
  const type = NFE_PAYMENT_TYPES[nfe.paymentTypes[0] as string];
  if (type === undefined) return null;
  const matches = catalog.paymentMethods.filter(
    (method) => method.status === "active" && method.type === type,
  );
  return matches.length === 1 ? (matches[0]?.name ?? null) : null;
}

/**
 * Lançamentos da NF-e (E14a), funções puras: um por item, agrupados por categoria
 * (`groupReceiptEntries`). `categoryNames[i]` é a categoria do item `i` (nome da lista que quem
 * chama enviou à IA; `null` = sem categoria, vira "Outras despesas" com `category_to_review`).
 * A soma dos itens pode diferir do vNF (arredondamento, rateio de frete): a diferença vai para o
 * maior grupo, que ganha `amount_to_review`; o total gravado fica igual ao vNF (DD-48). Se a
 * soma passar do vNF por mais que o maior grupo vale, o excesso sai dos grupos em ordem de
 * tamanho; grupo que zera é descartado, e item de valor zero nunca vira lançamento. Competência e pagamento = data de emissão (`paid_on` do extraído fica nulo).
 */
export function planNfeEntries(input: {
  nfe: NfeDocument;
  categoryNames: readonly (string | null)[];
  catalog: CatalogSnapshot;
}): ReadyEntry[] {
  const { nfe, catalog } = input;
  const supplier = resolveSupplierByDocument(catalog, nfe.issuer);
  const supplierHint =
    supplier.kind === "existing"
      ? (catalog.suppliers.find((candidate) => candidate.id === supplier.supplierId)?.name ??
        nfe.issuer.name)
      : supplier.name;
  const payment = paymentHint(nfe, catalog);

  const items: ReadyEntry[] = nfe.items.flatMap((item, index) => {
    if (item.valueCents === 0) return []; // item de valor zero não vira lançamento
    const name = input.categoryNames[index] ?? null;
    const description = sanitizeDescription(item.description) || "Item da nota";
    const flags: EntryFlag[] = name === null ? ["category_to_review"] : [];
    return [
      {
        extracted: {
          type: "expense",
          description,
          occurred_on: nfe.issuedOn,
          paid_on: null,
          orders: null,
          asset_kind: null,
          asset_decision: null,
          quantity: null,
          quantity_unit: null,
          unit_price_cents: null,
          total_cents: item.valueCents,
          category_hint: name ?? FALLBACK_CATEGORY,
          supplier_hint: supplierHint,
          payment_method_hint: payment,
          sales_channel_hint: null,
          missing_fields: [],
        },
        amountCents: asMoney(item.valueCents),
        occurredOn: nfe.issuedOn,
        paidOn: nfe.issuedOn,
        orders: null,
        description,
        flags,
      },
    ];
  });

  const grouped = groupReceiptEntries(items, catalog);
  const sum = grouped.reduce((total, entry) => total + entry.amountCents, 0);
  let diff = nfe.totalCents - sum;
  if (diff === 0) return grouped;

  const order = grouped
    .map((entry, index) => ({ index, cents: entry.amountCents }))
    .sort((a, b) => b.cents - a.cents || a.index - b.index);
  const adjusted = [...grouped];
  for (const { index } of order) {
    if (diff === 0) break;
    const entry = grouped[index] as ReadyEntry;
    // Diferença positiva cabe toda no maior grupo; negativa sai até zerar o grupo.
    const delta = diff > 0 ? diff : -Math.min(-diff, entry.amountCents);
    const amount = asMoney(entry.amountCents + delta);
    diff -= delta;
    adjusted[index] = {
      ...entry,
      amountCents: amount,
      extracted: { ...entry.extracted, total_cents: amount },
      flags: [...new Set<EntryFlag>([...entry.flags, "amount_to_review"])],
    };
  }
  // Grupo que zerou no ajuste pelo vNF não vira lançamento; o total continua igual ao vNF.
  return adjusted.filter((entry) => entry.amountCents > 0);
}
