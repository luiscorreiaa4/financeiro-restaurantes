import { describe, expect, it } from "vitest";
import { catalog } from "../../test/import-catalog";
import { PANEL_FUTURE_DAYS } from "../entry/panel-edit";
import {
  dropTrailingBlankRows,
  type InterpretContext,
  type InterpretedRow,
  interpretImportRow,
  interpretImportRows,
} from "./interpret-row";
import type { ColumnMapping } from "./mapping";
import type { ImportKind } from "./types";

// 0 data, 1 descrição, 2 valor, 3 débito, 4 crédito, 5 tipo, 6 categoria, 7 forma, 8 canal,
// 9 fornecedor, 10 pedidos, 11 pagamento
const mapping: ColumnMapping = {
  headerRow: 0,
  columns: {
    date: 0,
    description: 1,
    amount: 2,
    debit: 3,
    credit: 4,
    type: 5,
    category: 6,
    paymentMethod: 7,
    salesChannel: 8,
    supplier: 9,
    orders: 10,
    paidOn: 11,
  },
  direction: "by_sign",
  dateOrder: "dmy",
  decimalSeparator: ",",
};

const TODAY = "2026-12-07";
const plusDays = (days: number) =>
  new Date(Date.UTC(2026, 11, 7 + days)).toISOString().slice(0, 10);

interface Row {
  date?: string;
  description?: string;
  amount?: string;
  debit?: string;
  credit?: string;
  type?: string;
  category?: string;
  payment?: string;
  channel?: string;
  supplier?: string;
  orders?: string;
  paidOn?: string;
}

const cellsOf = (row: Row): string[] => [
  row.date ?? "01/11/2026",
  row.description ?? "Compra",
  row.amount ?? "-10,00",
  row.debit ?? "",
  row.credit ?? "",
  row.type ?? "",
  row.category ?? "",
  row.payment ?? "",
  row.channel ?? "",
  row.supplier ?? "",
  row.orders ?? "",
  row.paidOn ?? "",
];

function read(
  row: Row,
  options: {
    mapping?: Partial<ColumnMapping>;
    kind?: ImportKind;
    channels?: typeof catalog.salesChannels;
    defaultChannel?: string | null;
    categories?: typeof catalog.categories;
    numericColumns?: ReadonlySet<number>;
  } = {},
): InterpretedRow {
  return interpretImportRow(
    cellsOf(row),
    { ...mapping, ...options.mapping },
    {
      kind: options.kind ?? "spreadsheet_entries",
      today: TODAY,
      ...(options.numericColumns ? { numericColumns: options.numericColumns } : {}),
      catalog: {
        ...catalog,
        salesChannels: options.channels ?? catalog.salesChannels,
        categories: options.categories ?? catalog.categories,
      },
      unitDefaultChannelId: options.defaultChannel === undefined ? "salao" : options.defaultChannel,
    },
  );
}

function okRow(...args: Parameters<typeof read>) {
  const result = read(...args);
  if (result.status !== "ok") throw new Error(result.errorCode);
  return result;
}

const errorOf = (...args: Parameters<typeof read>) => {
  const result = read(...args);
  return result.status === "error" ? result.errorCode : "ok";
};

describe("interpretação de linha importada (RF35)", () => {
  it("lê 120 linhas e a soma bate com o arquivo (RF35.CA01)", () => {
    let expected = 0;
    let total = 0;
    for (let index = 1; index <= 120; index++) {
      const cents = index * 1000 + (index % 100);
      expected += cents;
      const amount = `-${Math.floor(cents / 100)},${String(cents % 100).padStart(2, "0")}`;
      total += okRow({ amount, description: `Item ${index}` }).amountCents;
    }
    expect(total).toBe(expected);
  });

  it("devolve a linha completa", () => {
    expect(
      okRow({
        description: "  Picanha  ",
        amount: "-1.234,56",
        category: "carnes",
        payment: "PIX",
        supplier: "Atacadão",
        paidOn: "05/11/2026",
      }),
    ).toEqual({
      status: "ok",
      occurredOn: "2026-11-01",
      description: "Picanha",
      amountCents: 123456,
      direction: "expense",
      categoryName: "Carnes",
      categoryId: "cat-carnes",
      paymentMethodId: "pix",
      salesChannelId: null,
      supplierName: "Atacadão",
      orders: null,
      paidOn: "2026-11-05",
      flags: [],
    });
  });

  it("não marca data antiga: histórico é o propósito (RF35.Obs7)", () => {
    expect(okRow({ date: "01/01/2019" }).flags).toEqual([]);
  });

  describe("data", () => {
    it("segue a ordem do mapeamento", () => {
      expect(okRow({ date: "1/2/2026" }).occurredOn).toBe("2026-02-01");
      expect(okRow({ date: "1/2/2026" }, { mapping: { dateOrder: "mdy" } }).occurredOn).toBe(
        "2026-01-02",
      );
      expect(okRow({ date: "2026-11-01" }, { mapping: { dateOrder: "ymd" } }).occurredOn).toBe(
        "2026-11-01",
      );
    });

    it("aceita hora junto e serial do Excel", () => {
      expect(
        okRow({ date: "2026-11-01 00:00" }, { mapping: { dateOrder: "ymd" } }).occurredOn,
      ).toBe("2026-11-01");
      expect(
        okRow({ date: "2026-11-01T13:45:00Z" }, { mapping: { dateOrder: "ymd" } }).occurredOn,
      ).toBe("2026-11-01");
      expect(okRow({ date: "45291" }).occurredOn).toBe("2023-12-31");
    });

    it("recusa data inexistente, vazia, de ano curto ou fora da ordem", () => {
      for (const date of ["31/02/2026", "", "ontem", "01/11/26", "2026-11-01", "01/11-2026"]) {
        expect(errorOf({ date })).toBe("invalid_date");
      }
    });

    it("recusa antes de 2000 e além do limite futuro do painel", () => {
      const ymd = { mapping: { dateOrder: "ymd" } } as const;
      expect(okRow({ date: "2000-01-01" }, ymd).occurredOn).toBe("2000-01-01");
      expect(errorOf({ date: "1999-12-31" }, ymd)).toBe("invalid_date");
      expect(errorOf({ date: "2026" })).toBe("invalid_date");
      const limit = plusDays(PANEL_FUTURE_DAYS);
      expect(okRow({ date: limit }, ymd).occurredOn).toBe(limit);
      expect(errorOf({ date: plusDays(PANEL_FUTURE_DAYS + 1) }, ymd)).toBe("invalid_date");
    });

    it("pagamento pode ser futuro, como no painel, mas não anterior a 2000", () => {
      expect(okRow({ paidOn: "01/01/2030" }).paidOn).toBe("2030-01-01");
      expect(errorOf({ paidOn: "31/12/1999" })).toBe("invalid_date");
      expect(errorOf({ paidOn: "100" })).toBe("invalid_date");
      // número solto que viraria o ano 2752
      expect(errorOf({ paidOn: "311226" })).toBe("invalid_date");
    });

    it("recusa data de pagamento inválida", () => {
      expect(errorOf({ paidOn: "31/11/2026" })).toBe("invalid_date");
    });
  });

  describe("valor e direção", () => {
    it("pelo sinal: negativo e parênteses são despesa, positivo é receita", () => {
      expect(okRow({ amount: "R$ -10,00" })).toMatchObject({
        direction: "expense",
        amountCents: 1000,
      });
      expect(okRow({ amount: "(R$ 10,00)" }).direction).toBe("expense");
      expect(okRow({ amount: "-R$ 10,00" }).direction).toBe("expense");
      expect(okRow({ amount: "R$ 10,00" })).toMatchObject({
        direction: "revenue",
        amountCents: 1000,
      });
    });

    it("lê ponto decimal e arredonda o resto de ponto flutuante do Excel", () => {
      const dot = { mapping: { decimalSeparator: "." } } as const;
      expect(okRow({ amount: "-12.339999999999998" }, dot).amountCents).toBe(1234);
      expect(okRow({ amount: "1,234.5" }, dot).amountCents).toBe(123450);
    });

    it("recusa separador de milhar fora do lugar em vez de multiplicar o valor", () => {
      expect(errorOf({ amount: "12.5" })).toBe("invalid_amount");
      expect(errorOf({ amount: "12,50" }, { mapping: { decimalSeparator: "." } })).toBe(
        "invalid_amount",
      );
    });

    it("distingue vazio, zero e inválido", () => {
      expect(errorOf({ amount: "  " })).toBe("empty_amount");
      expect(errorOf({ amount: "0,00" })).toBe("zero_amount");
      for (const amount of ["abc", "10 reais", "1e5", "(-10,00)", "--10", "100.000.000,01"]) {
        expect(errorOf({ amount })).toBe("invalid_amount");
      }
    });

    it("não junta números separados por espaço", () => {
      for (const amount of ["10 20,00", "12 34", "1 234,50", "-R$ 1 0"]) {
        expect(errorOf({ amount })).toBe("invalid_amount");
      }
      expect(okRow({ amount: " - R$ 10,00 " }).amountCents).toBe(1000);
      expect(okRow({ amount: "( R$ 10,00 )" }).direction).toBe("expense");
      expect(okRow({ amount: "R$ - 10,00" }).direction).toBe("expense");
    });

    it("célula numérica do XLSX tem ponto decimal, qualquer que seja o mapeamento", () => {
      const numeric = { numericColumns: new Set([2]) };
      expect(okRow({ amount: "-12.345" }, numeric).amountCents).toBe(1235);
      expect(okRow({ amount: "12.5" }, numeric).amountCents).toBe(1250);
      expect(errorOf({ amount: "1.5E-2" }, numeric)).toBe("invalid_amount");
      expect(errorOf({ amount: "1,234.5" }, numeric)).toBe("invalid_amount");
      expect(okRow({ amount: "800", orders: "32.0" }, { numericColumns: new Set([10]) })).toEqual(
        expect.objectContaining({ orders: 32 }),
      );
      // Coluna de texto continua seguindo o mapeamento.
      expect(okRow({ amount: "-12.345" }, { numericColumns: new Set([3]) }).amountCents).toBe(
        1234500,
      );
    });

    it("pela coluna de tipo", () => {
      const by = { mapping: { direction: "by_column" } } as const;
      expect(okRow({ type: "Entrada", amount: "10" }, by).direction).toBe("revenue");
      expect(okRow({ type: "Saída", amount: "10" }, by).direction).toBe("expense");
      expect(okRow({ type: "D", amount: "-10" }, by).direction).toBe("expense");
      expect(errorOf({ type: "talvez", amount: "10" }, by)).toBe("invalid_amount");
      expect(errorOf({ type: "receita", amount: "-10" }, by)).toBe("invalid_amount");
    });

    it("tudo despesa aceita os dois sinais; tudo receita recusa negativo", () => {
      const expense = { mapping: { direction: "all_expense" } } as const;
      const revenue = { mapping: { direction: "all_revenue" } } as const;
      expect(okRow({ amount: "10" }, expense).direction).toBe("expense");
      expect(okRow({ amount: "-10" }, expense).amountCents).toBe(1000);
      expect(okRow({ amount: "10" }, revenue).direction).toBe("revenue");
      expect(errorOf({ amount: "-10" }, revenue)).toBe("invalid_amount");
    });

    it("colunas de débito e crédito", () => {
      const split = { mapping: { direction: "debit_credit" } } as const;
      expect(okRow({ debit: "-10,00", credit: "0,00" }, split)).toMatchObject({
        direction: "expense",
        amountCents: 1000,
      });
      expect(okRow({ credit: "20,00" }, split).direction).toBe("revenue");
      expect(errorOf({}, split)).toBe("empty_amount");
      expect(errorOf({ debit: "0" }, split)).toBe("zero_amount");
      expect(errorOf({ debit: "1", credit: "2" }, split)).toBe("invalid_amount");
      expect(errorOf({ debit: "x", credit: "2" }, split)).toBe("invalid_amount");
    });

    it("relatório de vendas é sempre receita", () => {
      const sales = { kind: "sales_report" } as const;
      expect(okRow({ amount: "10" }, { ...sales, mapping: { direction: "all_expense" } })).toEqual(
        expect.objectContaining({ direction: "revenue" }),
      );
      expect(errorOf({ amount: "-10" }, sales)).toBe("invalid_amount");
      const split = { ...sales, mapping: { direction: "debit_credit" } } as const;
      expect(okRow({ credit: "10" }, split).direction).toBe("revenue");
      expect(errorOf({ debit: "10" }, split)).toBe("invalid_amount");
    });
  });

  describe("categoria, forma, canal e fornecedor", () => {
    it("aceita categoria ativa do mesmo tipo da linha, inclusive a categoria pai", () => {
      expect(okRow({ category: "Insumos" })).toMatchObject({
        categoryName: "Insumos",
        categoryId: "cat-insumos",
      });
      expect(okRow({ category: "Antiga" }).categoryId).toBeNull();
      expect(okRow({ category: "Vendas" }).categoryName).toBeNull();
      expect(okRow({ category: "equipamentos" }).categoryName).toBe("Equipamentos");
      expect(okRow({ category: "vendas", amount: "10" }).categoryName).toBe("Vendas");
    });

    it("entre homônimas, fica com a sensível (falha fechado)", () => {
      const categories = [
        { id: "livre", name: "Extras", kind: "expense", isSensitive: false },
        { id: "folha", name: "extras", kind: "expense", isSensitive: true },
      ] as const;
      expect(okRow({ category: "Extras" }, { categories }).categoryId).toBe("folha");
    });

    it("forma desconhecida ou vazia vira Não informada", () => {
      expect(okRow({ payment: "fiado" }).paymentMethodId).toBe("nao-informada");
      expect(okRow({}).paymentMethodId).toBe("nao-informada");
      expect(okRow({ payment: "cartão" }).paymentMethodId).toBe("credito");
    });

    it("receita sem canal conhecido usa o padrão da unidade e pede revisão (RF12.R9)", () => {
      expect(okRow({ amount: "10", channel: "ifood" })).toMatchObject({
        salesChannelId: "ifood",
        flags: [],
      });
      expect(okRow({ amount: "10", channel: "balcão" })).toMatchObject({
        salesChannelId: "salao",
        flags: ["channel_to_review"],
      });
      expect(okRow({ amount: "10" }, { defaultChannel: null })).toMatchObject({
        salesChannelId: "sem",
        flags: ["channel_to_review"],
      });
    });

    it("empresa com um só canal ativo usa esse sem sinal (RF09.Obs3)", () => {
      const channels = catalog.salesChannels.filter((item) => item.id === "ifood");
      expect(okRow({ amount: "10" }, { channels })).toMatchObject({
        salesChannelId: "ifood",
        flags: [],
      });
    });

    it("limpa CPF da descrição e do fornecedor", () => {
      const row = okRow({
        description: "Diária 123.456.789-09",
        supplier: "João 123.456.789-09",
      });
      expect(row.description).toBe("Diária");
      expect(row.supplierName).toBe("João");
      expect(okRow({ supplier: "x" }).supplierName).toBeNull();
    });

    it("linha sem descrição ganha um texto padrão", () => {
      expect(okRow({ description: "" }).description).toBe("Lançamento importado");
      expect(okRow({ description: "", amount: "10" }, { kind: "sales_report" }).description).toBe(
        "Venda importada",
      );
    });
  });

  describe("pedidos (RF12.R22)", () => {
    it("lê o número de pedidos da venda", () => {
      expect(okRow({ amount: "800", orders: "32" }).orders).toBe(32);
      expect(okRow({ amount: "800", orders: "1.200" }).orders).toBe(1200);
      expect(okRow({ amount: "800", orders: "32,0" }).orders).toBe(32);
    });

    it("recusa zero, fração e texto", () => {
      for (const orders of ["0", "-1", "1,5", "muitos", "9999999999"]) {
        expect(errorOf({ amount: "800", orders })).toBe("invalid_orders");
      }
    });

    it("recusa pedidos em despesa", () => {
      expect(errorOf({ orders: "3" })).toBe("orders_on_expense");
    });
  });
});

describe("linhas vazias no fim do arquivo", () => {
  it("são descartadas; as do meio ficam", () => {
    expect(dropTrailingBlankRows([["a"], [], ["b"], ["", "  "], []])).toEqual([["a"], [], ["b"]]);
  });
});

describe("sinais misturados numa coluna só de despesa", () => {
  const ctx: InterpretContext = {
    kind: "spreadsheet_entries",
    catalog,
    unitDefaultChannelId: "salao",
    today: TODAY,
  };
  const run = (rows: Row[], direction: ColumnMapping["direction"]) =>
    interpretImportRows(rows.map(cellsOf), { ...mapping, direction }, ctx).map((row) =>
      row.status === "ok" ? row.direction : row.errorCode,
    );
  const amounts = (...values: string[]) => values.map((amount) => ({ amount }));

  it("erra a minoria (o estorno não vira despesa)", () => {
    expect(run(amounts("10", "20", "-5"), "all_expense")).toEqual([
      "expense",
      "expense",
      "mixed_sign",
    ]);
    expect(run(amounts("-10", "(20)", "5"), "all_expense")).toEqual([
      "expense",
      "expense",
      "mixed_sign",
    ]);
  });

  it("no empate, erra as negativas", () => {
    expect(run(amounts("-10", "20"), "all_expense")).toEqual(["mixed_sign", "expense"]);
  });

  it("arquivo todo negativo entra como despesa", () => {
    expect(run(amounts("-10", "-20"), "all_expense")).toEqual(["expense", "expense"]);
  });

  it("pela coluna de tipo, conta só as linhas de despesa", () => {
    const rows = [
      { type: "receita", amount: "30" },
      { type: "receita", amount: "40" },
      { type: "despesa", amount: "-10" },
      { type: "despesa", amount: "-20" },
      { type: "despesa", amount: "5" },
    ];
    expect(run(rows, "by_column")).toEqual([
      "revenue",
      "revenue",
      "expense",
      "expense",
      "mixed_sign",
    ]);
  });

  it("vale para a coluna de débito", () => {
    const rows = [{ debit: "10" }, { debit: "20" }, { debit: "-5" }, { credit: "7" }];
    expect(run(rows, "debit_credit")).toEqual(["expense", "expense", "mixed_sign", "revenue"]);
  });

  it("não vale quando o sinal é a própria direção", () => {
    expect(run(amounts("10", "20", "-5"), "by_sign")).toEqual(["revenue", "revenue", "expense"]);
  });

  it("linha com outro erro não conta para a maioria", () => {
    const rows = [{ amount: "10", date: "x" }, { amount: "10", date: "x" }, { amount: "-5" }];
    expect(run(rows, "all_expense")).toEqual(["invalid_date", "invalid_date", "expense"]);
  });
});
