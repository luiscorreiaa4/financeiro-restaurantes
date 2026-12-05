import { describe, expect, it } from "vitest";
import type { CatalogSnapshot, CatalogUnit } from "../entry/catalog";
import type { Actor } from "../permissions/permissions";
import {
  ALL_UNITS_LABEL,
  dimensionOf,
  QUERY_INPUT_SCHEMAS,
  resolveQueryUnits,
  WHATSAPP_QUERY_KINDS,
  WhatsappQuerySchema,
  whatsappQueryAccess,
} from "./whatsapp-query";

const unit = (id: string, name: string, aliases: string[] = [], status = "active"): CatalogUnit =>
  ({ id, name, aliases, status, defaultSalesChannelId: null, cnpj: null }) as CatalogUnit;

const catalog = (units: CatalogUnit[]): CatalogSnapshot => ({
  categories: [],
  suppliers: [],
  paymentMethods: [],
  salesChannels: [],
  units,
  tenantCnpj: null,
});

const centro = unit("u1", "Centro", ["matriz"]);
const praia = unit("u2", "Praia");
const praca = unit("u3", "Praça", ["praia"]);
const velha = unit("u4", "Velha", [], "inactive");
const cat = catalog([centro, praia, praca, velha]);

describe("resolveQueryUnits", () => {
  it("current usa a unidade atual de acesso", () => {
    expect(
      resolveQueryUnits({
        ref: { kind: "current" },
        catalog: cat,
        currentUnitId: "u2",
        accessibleIds: ["u1", "u2"],
      }),
    ).toEqual({ kind: "ok", unitIds: ["u2"], label: "Praia" });
  });

  it("current sem unidade atual cai na primeira ativa de acesso", () => {
    expect(
      resolveQueryUnits({
        ref: { kind: "current" },
        catalog: cat,
        currentUnitId: "u3",
        accessibleIds: ["u1", "u2"],
      }),
    ).toEqual({ kind: "ok", unitIds: ["u1"], label: "Centro" });
    expect(
      resolveQueryUnits({
        ref: { kind: "current" },
        catalog: cat,
        currentUnitId: null,
        accessibleIds: [],
      }),
    ).toEqual({ kind: "not_found" });
  });

  it("current apontando para unidade inativa de acesso continua consultável", () => {
    expect(
      resolveQueryUnits({
        ref: { kind: "current" },
        catalog: cat,
        currentUnitId: "u4",
        accessibleIds: ["u1", "u4"],
      }),
    ).toEqual({ kind: "ok", unitIds: ["u4"], label: "Velha" });
  });

  it("all junta as de acesso, com rótulo geral ou o nome da única", () => {
    expect(
      resolveQueryUnits({
        ref: { kind: "all" },
        catalog: cat,
        currentUnitId: null,
        accessibleIds: ["u1", "u2", "u4"],
      }),
    ).toEqual({ kind: "ok", unitIds: ["u1", "u2", "u4"], label: ALL_UNITS_LABEL });
    expect(
      resolveQueryUnits({
        ref: { kind: "all" },
        catalog: cat,
        currentUnitId: null,
        accessibleIds: ["u1"],
      }),
    ).toEqual({ kind: "ok", unitIds: ["u1"], label: "Centro" });
  });

  it("named casa nome ou apelido sem acento nem caixa", () => {
    const base = { catalog: cat, currentUnitId: null, accessibleIds: ["u1", "u3"] };
    expect(resolveQueryUnits({ ...base, ref: { kind: "named", name: " MATRIZ " } })).toEqual({
      kind: "ok",
      unitIds: ["u1"],
      label: "Centro",
    });
    expect(resolveQueryUnits({ ...base, ref: { kind: "named", name: "praca" } })).toEqual({
      kind: "ok",
      unitIds: ["u3"],
      label: "Praça",
    });
  });

  it("unidade fora do acesso é igual a nome inexistente", () => {
    const base = { catalog: cat, currentUnitId: null, accessibleIds: ["u1"] };
    expect(resolveQueryUnits({ ...base, ref: { kind: "named", name: "Praia" } })).toEqual({
      kind: "not_found",
    });
    expect(resolveQueryUnits({ ...base, ref: { kind: "named", name: "Nada" } })).toEqual({
      kind: "not_found",
    });
  });

  it("nome que casa duas unidades de acesso é ambíguo", () => {
    expect(
      resolveQueryUnits({
        ref: { kind: "named", name: "praia" },
        catalog: cat,
        currentUnitId: null,
        accessibleIds: ["u2", "u3"],
      }),
    ).toEqual({ kind: "ambiguous", options: ["Praia", "Praça"] });
  });

  it("unidade inativa de acesso continua consultável", () => {
    expect(
      resolveQueryUnits({
        ref: { kind: "named", name: "velha" },
        catalog: cat,
        currentUnitId: null,
        accessibleIds: ["u4"],
      }),
    ).toEqual({ kind: "ok", unitIds: ["u4"], label: "Velha" });
  });
});

describe("whatsappQueryAccess", () => {
  const actor = (
    role: Actor["role"],
    permissions: Actor["permissions"] = [],
    units: Actor["units"] = "all",
  ): Actor => ({
    role,
    permissions,
    units,
    panelAccess: false,
  });

  it("dono vê o resumo e a folha", () => {
    expect(whatsappQueryAccess(actor("owner"), "summary", ["u1"])).toEqual({
      kind: "allowed",
      canSeePayroll: true,
    });
  });

  it("gerente depende de VER_FOLHA", () => {
    expect(whatsappQueryAccess(actor("manager"), "summary", ["u1"])).toEqual({
      kind: "allowed",
      canSeePayroll: false,
    });
    expect(whatsappQueryAccess(actor("manager", ["VER_FOLHA"]), "summary", ["u1"])).toEqual({
      kind: "allowed",
      canSeePayroll: true,
    });
  });

  it("lançador precisa da permissão e da unidade", () => {
    expect(whatsappQueryAccess(actor("staff", [], ["u1"]), "summary", ["u1"])).toEqual({
      kind: "denied",
    });
    const staff = actor("staff", ["CONSULTAR_RELATORIOS_WHATSAPP"], ["u1"]);
    expect(whatsappQueryAccess(staff, "summary", ["u1"])).toEqual({
      kind: "allowed",
      canSeePayroll: false,
    });
    expect(whatsappQueryAccess(staff, "summary", ["u1", "u2"])).toEqual({ kind: "denied" });
  });

  it("lista de unidades vazia é negada", () => {
    expect(whatsappQueryAccess(actor("owner"), "summary", [])).toEqual({ kind: "denied" });
    expect(whatsappQueryAccess(actor("owner"), "my_entries", [])).toEqual({ kind: "denied" });
  });

  it("my_entries vale para os três papéis", () => {
    for (const a of [actor("owner"), actor("manager"), actor("staff", [], ["u1"])]) {
      expect(whatsappQueryAccess(a, "my_entries", ["u1"]).kind).toBe("allowed");
    }
  });
});

describe("WhatsappQuerySchema", () => {
  const ok = { query: "summary", period: { kind: "today" }, unit: { kind: "current" } };
  it("aceita consulta válida", () => {
    expect(WhatsappQuerySchema.safeParse(ok).success).toBe(true);
  });
  it("recusa query desconhecida e mês 13", () => {
    expect(WhatsappQuerySchema.safeParse({ ...ok, query: "x" }).success).toBe(false);
    expect(
      WhatsappQuerySchema.safeParse({ ...ok, period: { kind: "month", month: 13, year: null } })
        .success,
    ).toBe(false);
  });
});

describe("tipos novos da E12b", () => {
  const period = { kind: "month", month: 9, year: null } as const;
  const unitRef = { kind: "current" } as const;
  const newKinds = [
    "by_category",
    "by_supplier",
    "by_payment_method",
    "by_sales_channel",
    "evolution",
    "item_price",
  ] as const;

  it("aceita por categoria com item e type nulo", () => {
    const parsed = WhatsappQuerySchema.safeParse({
      query: "by_category",
      period,
      unit: unitRef,
      item: "bebidas",
      type: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("item citado junta espaços e quebras de linha num espaço só", () => {
    const parsed = WhatsappQuerySchema.parse({
      query: "item_price",
      period,
      unit: unitRef,
      item: "  filé\n\nmignon \t 5kg ",
    });
    expect(parsed).toMatchObject({ item: "filé mignon 5kg" });
    const byCategory = QUERY_INPUT_SCHEMAS.by_category.parse({
      period,
      unit: unitRef,
      item: "bebidas\r\nquentes",
      type: null,
    });
    expect(byCategory.item).toBe("bebidas quentes");
    const blank = { query: "item_price", period, unit: unitRef, item: "\n \n" };
    expect(WhatsappQuerySchema.safeParse(blank).success).toBe(false);
  });

  it("recusa item_price sem item", () => {
    expect(
      WhatsappQuerySchema.safeParse({ query: "item_price", period, unit: unitRef, item: null })
        .success,
    ).toBe(false);
  });

  it("recusa campo extra em qualquer ramo", () => {
    const bases = [
      { query: "summary" },
      { query: "my_entries" },
      { query: "by_category", item: null, type: null },
      { query: "by_payment_method", item: null, type: null },
      { query: "by_supplier", item: null },
      { query: "by_sales_channel", item: null },
      { query: "evolution" },
      { query: "item_price", item: "arroz" },
    ];
    for (const base of bases) {
      const ok = { ...base, period, unit: unitRef };
      expect(WhatsappQuerySchema.safeParse(ok).success).toBe(true);
      expect(WhatsappQuerySchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    }
  });

  it("recusa type em by_supplier", () => {
    expect(
      WhatsappQuerySchema.safeParse({
        query: "by_supplier",
        period,
        unit: unitRef,
        item: null,
        type: "expense",
      }).success,
    ).toBe(false);
  });

  it("schemas de entrada não levam query", () => {
    for (const kind of WHATSAPP_QUERY_KINDS) {
      expect("query" in QUERY_INPUT_SCHEMAS[kind].shape).toBe(false);
    }
  });

  it("lançador sem permissão é negado nos seis tipos novos e liberado em my_entries", () => {
    const staff: Actor = { role: "staff", permissions: [], units: ["u1"], panelAccess: false };
    for (const kind of newKinds) {
      expect(whatsappQueryAccess(staff, kind, ["u1"])).toEqual({ kind: "denied" });
    }
    expect(whatsappQueryAccess(staff, "my_entries", ["u1"]).kind).toBe("allowed");
  });

  it("gerente sem folha e dono nos tipos novos", () => {
    const manager: Actor = { role: "manager", permissions: [], units: "all", panelAccess: false };
    const owner: Actor = { role: "owner", permissions: [], units: "all", panelAccess: false };
    expect(whatsappQueryAccess(manager, "by_category", ["u1"])).toEqual({
      kind: "allowed",
      canSeePayroll: false,
    });
    expect(whatsappQueryAccess(owner, "evolution", ["u1"])).toEqual({
      kind: "allowed",
      canSeePayroll: true,
    });
  });

  it("dimensionOf", () => {
    expect(dimensionOf("by_sales_channel")).toBe("sales_channel");
    expect(dimensionOf("by_category")).toBe("category");
    expect(dimensionOf("evolution")).toBeNull();
    expect(dimensionOf("summary")).toBeNull();
  });
});
