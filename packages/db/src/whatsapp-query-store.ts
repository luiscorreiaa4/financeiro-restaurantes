import type {
  EntryKindFilter,
  ItemPriceResult,
  QueryDimension,
  QueryScopeInput,
  WhatsappQueryStore,
} from "@app/core";
import { and, eq, gt, type SQL, sql } from "drizzle-orm";
import { whatsappQueries } from "../schema";
import { type Database, withTenant } from "./client";
import { arrayLiteral, entryReader, sensitiveExpression, toCents } from "./entry-reader";
import { reportReader } from "./report-reader";

/**
 * Chave de agrupamento por dimensão: texto fixo do código (`sql.raw` só com constante). A
 * subcategoria entra na mãe; categoria preenchida que a junção não traz fica com o próprio id
 * (vira "Outra categoria" no texto), e só a falta de categoria vira chave nula. O fornecedor
 * mesclado já foi reapontado para o destino pela mesclagem (`suppliers-settings-repo.ts`).
 */
const KEY: Record<QueryDimension, string> = {
  category: "coalesce(c.parent_id, c.id, e.category_id)",
  supplier: "e.supplier_id",
  payment_method: "e.payment_method_id",
  sales_channel: "e.sales_channel_id",
};

/** Despesa por categoria deixa o investimento fora, como a despesa do dashboard. */
const EXPENSE_COUNTED = "e.type = 'expense' and (c.kind is null or c.kind <> 'investment')";

function typeCondition(dimension: QueryDimension, type: EntryKindFilter): string {
  switch (dimension) {
    case "category":
      return type === "expense" ? EXPENSE_COUNTED : "e.type = 'revenue'";
    case "supplier":
      return "e.type = 'expense'";
    case "payment_method":
      return type === "expense" ? "e.type = 'expense'" : "e.type = 'revenue'";
    case "sales_channel":
      return "e.type = 'revenue'";
  }
}

/**
 * Tipo no total de um item citado (RF20.Obs7). Em categoria, o item já escolhe a categoria:
 * uma de investimento citada soma o que tem, sem a exclusão do ranking. As outras dimensões
 * seguem `typeCondition`.
 */
function itemTypeCondition(dimension: QueryDimension, type: EntryKindFilter): string {
  if (dimension === "category") {
    return type === "expense" ? "e.type = 'expense'" : "e.type = 'revenue'";
  }
  return typeCondition(dimension, type);
}

function itemCondition(dimension: QueryDimension, itemId: string): SQL {
  switch (dimension) {
    case "category":
      return sql`(c.id = ${itemId}::uuid or c.parent_id = ${itemId}::uuid)`;
    case "supplier":
      return sql`e.supplier_id = ${itemId}::uuid`;
    case "payment_method":
      return sql`e.payment_method_id = ${itemId}::uuid`;
    case "sales_channel":
      return sql`e.sales_channel_id = ${itemId}::uuid`;
  }
}

/**
 * Recorte comum: fora da lixeira, só as unidades pedidas (lista vazia não casa nada), período
 * por competência e, sem VER_FOLHA, sem sensível (falha fechado: categoria ausente conta).
 */
function scopeCondition(input: QueryScopeInput): SQL {
  const sensitive = input.excludeSensitive
    ? sql`and not ${sql.raw(sensitiveExpression("e", "c"))}`
    : sql``;
  return sql`e.deleted_at is null
    and e.unit_id = any(${arrayLiteral(input.unitIds)}::uuid[])
    and e.occurred_on between ${input.period.from}::date and ${input.period.to}::date
    ${sensitive}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Palavra como sai de `queryWords`: só `[a-z0-9]`, então nunca leva metacaractere de regex. */
const WORD = /^[a-z0-9]+$/;

/**
 * Descrição sem caixa nem acento, como `queryWords` faz no core. As maiúsculas acentuadas
 * também estão na lista para não depender do `lower` do locale do banco.
 */
const NORMALIZED_DESCRIPTION = `translate(lower(e.description),
  'áàâãäéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ',
  'aaaaaeeeeiiiiooooouuuucnaaaaaeeeeiiiiooooouuuucn')`;

const EMPTY_PRICES: ItemPriceResult = {
  quantityUnit: null,
  purchases: [],
  minCents: 0,
  maxCents: 0,
  avgCents: 0,
  matchedCount: 0,
  otherUnitCount: 0,
  withoutQuantityCount: 0,
};

interface RawPrices extends Record<string, unknown> {
  quantity_unit: string | null;
  without_quantity: string;
  with_quantity: string;
  matched: string;
  min_price: string;
  max_price: string;
  avg_price: string;
  purchases: {
    on_text: string;
    supplier_name: string | null;
    unit_price: string;
    quantity: string;
  }[];
}

/**
 * Leituras e cota das consultas pelo WhatsApp (E12a). Papel `app`, sempre dentro de
 * `withTenant` (regra 2). Os valores só passam adiante; nada é logado.
 */
export function createWhatsappQueryStore(db: Database): WhatsappQueryStore {
  return {
    periodSums(tenantId, { unitIds, period, excludeSensitive }) {
      return withTenant(db, tenantId, (tx) =>
        reportReader.periodSums(tx, { unitIds, canSeePayroll: false }, period, {
          excludeSensitive,
        }),
      );
    },

    async myEntries(tenantId, scope, query) {
      return withTenant(db, tenantId, async (tx) => {
        const [page, totals] = await Promise.all([
          entryReader.list(tx, scope, query),
          entryReader.totals(tx, scope, query),
        ]);
        return {
          rows: page.rows.map((row) => ({
            occurredOn: row.occurredOn,
            description: row.description,
            type: row.type,
            amountCents: row.amountCents,
          })),
          totals: {
            count: totals.count,
            revenueCents: totals.revenueCents,
            expenseCents: totals.expenseCents,
          },
        };
      });
    },

    breakdown(tenantId, input) {
      return withTenant(db, tenantId, async (tx) => {
        const result = await tx.execute<{ key: string | null; amount: string }>(sql`
          select (${sql.raw(KEY[input.dimension])})::text as key,
            sum(e.amount_cents)::bigint::text as amount
          from entries e
          left join categories c on c.id = e.category_id
          where ${sql.raw(typeCondition(input.dimension, input.type))}
            and ${scopeCondition(input)}
          group by 1
          order by sum(e.amount_cents) desc, 1 nulls last
        `);
        return result.rows.map((row) => ({ key: row.key, amountCents: toCents(row.amount) }));
      });
    },

    async itemTotal(tenantId, input) {
      // Id fora do formato não casa nada (falha fechado, sem erro de conversão no banco).
      if (!UUID.test(input.itemId)) return 0;
      const [row] = await withTenant(db, tenantId, async (tx) => {
        const result = await tx.execute<{ amount: string }>(sql`
          select coalesce(sum(e.amount_cents), 0)::bigint::text as amount
          from entries e
          left join categories c on c.id = e.category_id
          where ${sql.raw(itemTypeCondition(input.dimension, input.type))}
            and ${scopeCondition(input)}
            and ${itemCondition(input.dimension, input.itemId)}
        `);
        return result.rows;
      });
      return row === undefined ? 0 : toCents(row.amount);
    },

    monthly(tenantId, { unitIds, period, excludeSensitive }) {
      return withTenant(db, tenantId, (tx) =>
        reportReader.monthlySums(tx, { unitIds, canSeePayroll: false }, period, {
          excludeSensitive,
        }),
      );
    },

    async itemPrices(tenantId, input) {
      // Sem palavra, ou com palavra fora de `queryWords`, nada casa (falha fechado).
      if (input.words.length === 0 || !input.words.every((w) => WORD.test(w))) {
        return EMPTY_PRICES;
      }
      const limit = Math.max(0, Math.floor(input.limit));
      const words = sql.join(
        input.words.map((w) => sql`${sql.raw(NORMALIZED_DESCRIPTION)} ~ ${`\\m${w}\\M`}`),
        sql` and `,
      );
      const [row] = await withTenant(db, tenantId, async (tx) => {
        const result = await tx.execute<RawPrices>(sql`
          with m as (
            select e.id, e.occurred_on, e.created_at, e.amount_cents, e.quantity,
              e.quantity_unit, e.supplier_id
            from entries e
            left join categories c on c.id = e.category_id
            where e.type = 'expense' and ${scopeCondition(input)} and ${words}
          ),
          main as (
            select quantity_unit from m
            where quantity is not null
            group by quantity_unit
            order by count(*) desc, quantity_unit asc nulls last
            limit 1
          ),
          priced as (
            select m.*, round(m.amount_cents / m.quantity)::bigint as unit_price
            from m
            join main on main.quantity_unit is not distinct from m.quantity_unit
            where m.quantity is not null
          )
          select
            (select quantity_unit from main) as quantity_unit,
            (select count(*) from m where quantity is null)::text as without_quantity,
            (select count(*) from m where quantity is not null)::text as with_quantity,
            (select count(*) from priced)::text as matched,
            (select coalesce(min(unit_price), 0) from priced)::text as min_price,
            (select coalesce(max(unit_price), 0) from priced)::text as max_price,
            (select coalesce(round(sum(amount_cents) / sum(quantity)), 0) from priced)::bigint::text
              as avg_price,
            (
              select coalesce(json_agg(p order by p.occurred_on desc, p.created_at desc, p.id desc), '[]')
              from (
                select priced.id, priced.occurred_on, priced.created_at,
                  priced.occurred_on::text as on_text, s.name as supplier_name,
                  priced.unit_price::text as unit_price, priced.quantity::text as quantity
                from priced
                left join suppliers s on s.id = priced.supplier_id
                order by priced.occurred_on desc, priced.created_at desc, priced.id desc
                limit ${limit}
              ) p
            ) as purchases
        `);
        return result.rows;
      });
      if (row === undefined) return EMPTY_PRICES;
      const matchedCount = toCents(row.matched);
      return {
        quantityUnit: row.quantity_unit,
        purchases: row.purchases.map((p) => ({
          occurredOn: p.on_text,
          supplierName: p.supplier_name,
          unitPriceCents: toCents(p.unit_price),
          quantity: p.quantity,
        })),
        minCents: toCents(row.min_price),
        maxCents: toCents(row.max_price),
        avgCents: toCents(row.avg_price),
        matchedCount,
        otherUnitCount: toCents(row.with_quantity) - matchedCount,
        withoutQuantityCount: toCents(row.without_quantity),
      };
    },

    async countSince(tenantId, since) {
      const [row] = await withTenant(db, tenantId, (tx) =>
        tx
          .select({ n: sql<number>`count(*)::int` })
          .from(whatsappQueries)
          .where(and(eq(whatsappQueries.tenantId, tenantId), gt(whatsappQueries.createdAt, since))),
      );
      return row?.n ?? 0;
    },

    async record(input) {
      await withTenant(db, input.tenantId, (tx) =>
        tx
          .insert(whatsappQueries)
          .values({
            id: input.id,
            tenantId: input.tenantId,
            userId: input.userId,
            inboundMessageId: input.inboundMessageId,
            queryKind: input.queryKind,
          })
          .onConflictDoNothing({ target: whatsappQueries.inboundMessageId }),
      );
    },
  };
}
