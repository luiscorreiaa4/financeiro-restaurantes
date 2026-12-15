import { describe, expect, it } from "vitest";
import {
  categorySettingsSchema,
  categoryTreeSchema,
  feePreviewSchema,
  feeReapplicationInputSchema,
  feeReapplicationPreviewInputSchema,
  feeReapplicationPreviewSchema,
  feeReapplicationSchema,
  memberCreatedSchema,
  memberInputSchema,
  memberPatchSchema,
  memberSettingsSchema,
  mergeInputSchema,
  mergePreviewSchema,
  mergeResultSchema,
  paymentMethodInputSchema,
  paymentMethodPatchSchema,
  paymentMethodSettingsSchema,
  restrictedUnitsSchema,
  salesChannelInputSchema,
  salesChannelPatchSchema,
  salesChannelSettingsSchema,
  subcategoryInputSchema,
  subcategoryPatchSchema,
  supplierListSchema,
  supplierPatchSchema,
  supplierSettingsSchema,
  taxSettingsResponseSchema,
  taxSettingsUpdateSchema,
  unitInputSchema,
  unitPatchSchema,
  unitSettingsSchema,
} from "./settings";

const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const pmInput = {
  name: "Crédito Visa",
  type: "credit",
  feePercentBp: 350,
  feeFixedCents: 0,
  aliases: ["visa"],
  status: "active",
  isDefaultCard: false,
};
const pmSettings = { ...pmInput, id: ID, protected: false };
const scInput = { name: "iFood", type: "app", feePercentBp: 1200, aliases: [], status: "active" };
const unit = {
  name: "Centro",
  aliases: ["loja 1"],
  cnpj: null,
  uf: "SP",
  city: "São Paulo",
  timezone: "America/Sao_Paulo",
  status: "active",
  defaultSalesChannelId: null,
};
const range = { targetKind: "payment_method", targetId: ID, from: "2026-11-01", to: "2026-11-30" };

describe("contrato de configurações", () => {
  it("aceita forma de pagamento válida e recusa campo extra", () => {
    expect(paymentMethodInputSchema.safeParse(pmInput).success).toBe(true);
    expect(paymentMethodSettingsSchema.safeParse(pmSettings).success).toBe(true);
    expect(paymentMethodInputSchema.safeParse({ ...pmInput, extra: 1 }).success).toBe(false);
    expect(paymentMethodSettingsSchema.safeParse({ ...pmSettings, extra: 1 }).success).toBe(false);
  });

  it("recusa taxa acima de 10000 bp, fracionária e taxa fixa negativa", () => {
    expect(paymentMethodInputSchema.safeParse({ ...pmInput, feePercentBp: 10000 }).success).toBe(
      true,
    );
    expect(paymentMethodInputSchema.safeParse({ ...pmInput, feePercentBp: 10001 }).success).toBe(
      false,
    );
    expect(paymentMethodInputSchema.safeParse({ ...pmInput, feePercentBp: 1.5 }).success).toBe(
      false,
    );
    expect(paymentMethodInputSchema.safeParse({ ...pmInput, feeFixedCents: -1 }).success).toBe(
      false,
    );
    expect(paymentMethodPatchSchema.safeParse({ feePercentBp: 10001 }).success).toBe(false);
    expect(paymentMethodPatchSchema.safeParse({ feePercentBp: 10 }).success).toBe(true);
  });

  it("limita nome e apelidos", () => {
    expect(paymentMethodInputSchema.safeParse({ ...pmInput, name: "a" }).success).toBe(false);
    expect(paymentMethodInputSchema.safeParse({ ...pmInput, name: "a".repeat(41) }).success).toBe(
      false,
    );
    const eleven = Array.from({ length: 11 }, (_, i) => `a${i}`);
    expect(paymentMethodInputSchema.safeParse({ ...pmInput, aliases: eleven }).success).toBe(false);
  });

  it("canal de venda não tem taxa fixa nem cartão padrão", () => {
    expect(salesChannelInputSchema.safeParse(scInput).success).toBe(true);
    expect(salesChannelInputSchema.safeParse({ ...scInput, feeFixedCents: 0 }).success).toBe(false);
    expect(salesChannelInputSchema.safeParse({ ...scInput, isDefaultCard: true }).success).toBe(
      false,
    );
    expect(
      salesChannelSettingsSchema.safeParse({ ...scInput, id: ID, protected: true }).success,
    ).toBe(true);
    expect(salesChannelPatchSchema.safeParse({ feePercentBp: 10001 }).success).toBe(false);
  });

  it("unidade: limites e campo extra", () => {
    expect(unitInputSchema.safeParse(unit).success).toBe(true);
    expect(unitInputSchema.safeParse({ ...unit, extra: 1 }).success).toBe(false);
    expect(unitInputSchema.safeParse({ ...unit, name: "a" }).success).toBe(false);
    expect(
      unitInputSchema.safeParse({ ...unit, aliases: ["a", "b", "c", "d", "e", "f"] }).success,
    ).toBe(false);
    expect(unitInputSchema.safeParse({ ...unit, aliases: ["a".repeat(31)] }).success).toBe(false);
    expect(unitPatchSchema.safeParse({ name: "Novo" }).success).toBe(true);
    expect(unitSettingsSchema.safeParse({ ...unit, id: ID, onlyUnitMemberCount: 0 }).success).toBe(
      true,
    );
  });

  it("unidade antiga sem cidade e UF: a saída aceita nulo, a entrada e o patch não", () => {
    const legacy = { ...unit, id: ID, onlyUnitMemberCount: 0, city: null, uf: null };
    expect(unitSettingsSchema.safeParse(legacy).success).toBe(true);
    expect(unitInputSchema.safeParse({ ...unit, city: null }).success).toBe(false);
    expect(unitInputSchema.safeParse({ ...unit, uf: null }).success).toBe(false);
    expect(unitPatchSchema.safeParse({ city: null }).success).toBe(false);
    expect(unitPatchSchema.safeParse({ uf: null }).success).toBe(false);
  });

  it("prévia de taxa", () => {
    expect(
      feePreviewSchema.safeParse({ grossCents: 10000, feeCents: 350, netCents: 9650 }).success,
    ).toBe(true);
    expect(
      feePreviewSchema.safeParse({ grossCents: 9999, feeCents: 350, netCents: 9650 }).success,
    ).toBe(false);
  });

  it("prévia de reaplicação aceita delta negativo e recusa from > to", () => {
    expect(feeReapplicationPreviewInputSchema.safeParse(range).success).toBe(true);
    expect(
      feeReapplicationPreviewInputSchema.safeParse({ ...range, from: "2026-12-01" }).success,
    ).toBe(false);
    expect(feeReapplicationPreviewInputSchema.safeParse({ ...range, extra: 1 }).success).toBe(
      false,
    );
    expect(
      feeReapplicationPreviewSchema.safeParse({
        matched: 3,
        deltaNetCents: -1500,
        feePercentBp: 350,
        feeFixedCents: 0,
      }).success,
    ).toBe(true);
  });

  it("confirmação de reaplicação exige clientRequestId e período válido", () => {
    expect(feeReapplicationInputSchema.safeParse({ ...range, clientRequestId: ID }).success).toBe(
      true,
    );
    expect(feeReapplicationInputSchema.safeParse(range).success).toBe(false);
    expect(
      feeReapplicationInputSchema.safeParse({ ...range, from: "2026-12-01", clientRequestId: ID })
        .success,
    ).toBe(false);
  });

  it("reaplicação registrada", () => {
    const run = {
      id: ID,
      targetKind: "sales_channel",
      targetId: ID,
      from: "2026-11-01",
      to: "2026-11-30",
      status: "failed",
      errorCode: "generation_failed",
      matched: 3,
      updated: 1,
      skipped: 2,
      createdAt: "2026-11-23T10:00:00-03:00",
      finishedAt: null,
    };
    expect(feeReapplicationSchema.safeParse(run).success).toBe(true);
    expect(feeReapplicationSchema.safeParse({ ...run, status: "other" }).success).toBe(false);
    expect(feeReapplicationSchema.safeParse({ ...run, errorCode: null }).success).toBe(true);
  });

  it("unidades restritas", () => {
    expect(
      restrictedUnitsSchema.safeParse({ units: [{ id: ID, name: "Centro", tenantName: "Bar" }] })
        .success,
    ).toBe(true);
    expect(restrictedUnitsSchema.safeParse({ units: [], extra: 1 }).success).toBe(false);
  });
});

describe("contrato do imposto estimado (F12, RF39)", () => {
  const update = {
    enabled: true,
    regime: "simples_nacional",
    validFrom: "2026-11-01",
    params: { rbt12Cents: 24_000_000 },
  };

  it("aceita a atualização válida, com 'não sei' e sem parâmetros", () => {
    expect(taxSettingsUpdateSchema.safeParse(update).success).toBe(true);
    expect(
      taxSettingsUpdateSchema.safeParse({ ...update, regime: "not_sure", params: {} }).success,
    ).toBe(true);
  });

  it("recusa validFrom fora do dia 1, parâmetro desconhecido, negativo ou fracionário", () => {
    expect(taxSettingsUpdateSchema.safeParse({ ...update, validFrom: "2026-11-15" }).success).toBe(
      false,
    );
    expect(taxSettingsUpdateSchema.safeParse({ ...update, validFrom: "2026-13-01" }).success).toBe(
      false,
    );
    expect(taxSettingsUpdateSchema.safeParse({ ...update, params: { other: 1 } }).success).toBe(
      false,
    );
    expect(
      taxSettingsUpdateSchema.safeParse({ ...update, params: { rbt12Cents: -1 } }).success,
    ).toBe(false);
    expect(
      taxSettingsUpdateSchema.safeParse({ ...update, params: { creditsCents: 1.5 } }).success,
    ).toBe(false);
    expect(taxSettingsUpdateSchema.safeParse({ ...update, regime: "x" }).success).toBe(false);
    expect(taxSettingsUpdateSchema.safeParse({ ...update, extra: 1 }).success).toBe(false);
  });

  const response = {
    enabled: true,
    current: { validFrom: "2026-01-01", regime: "simples_nacional", params: { rbt12Cents: 1 } },
    periods: [{ validFrom: "2026-01-01", regime: "simples_nacional", params: { rbt12Cents: 1 } }],
    requiredParams: {
      mei: [],
      simples_nacional: ["rbt12Cents"],
      lucro_presumido: [],
      lucro_real: ["creditsCents"],
    },
    historyComplete: false,
  };

  it("aceita a resposta com e sem configuração atual", () => {
    expect(taxSettingsResponseSchema.safeParse(response).success).toBe(true);
    expect(
      taxSettingsResponseSchema.safeParse({
        ...response,
        enabled: false,
        current: null,
        periods: [],
      }).success,
    ).toBe(true);
    expect(taxSettingsResponseSchema.safeParse({ ...response, extra: 1 }).success).toBe(false);
  });

  it("o histórico aceita um período desligado em 'não sei' (senão o GET do dono dá 500)", () => {
    const withNotSure = {
      ...response,
      enabled: false,
      current: { validFrom: "2026-06-01", regime: "not_sure", params: {} },
      periods: [...response.periods, { validFrom: "2026-06-01", regime: "not_sure", params: {} }],
    };
    expect(taxSettingsResponseSchema.safeParse(withNotSure).success).toBe(true);
  });

  it("recusa vigência com mês ou ano impossível", () => {
    const update = {
      enabled: true,
      regime: "mei",
      validFrom: "2026-01-01",
      params: {},
    };
    expect(taxSettingsUpdateSchema.safeParse(update).success).toBe(true);
    for (const validFrom of ["2026-13-01", "0000-01-01", "2026-01-15"]) {
      expect(taxSettingsUpdateSchema.safeParse({ ...update, validFrom }).success, validFrom).toBe(
        false,
      );
    }
  });
});

describe("apelidos de forma e canal", () => {
  it("recusa apelido com mais de 40 caracteres", () => {
    const body = {
      name: "Crédito",
      type: "credit",
      feePercentBp: 320,
      feeFixedCents: 0,
      aliases: ["x".repeat(41)],
      status: "active",
      isDefaultCard: false,
    };
    expect(paymentMethodInputSchema.safeParse(body).success).toBe(false);
  });
});

describe("colaboradores", () => {
  const memberBody = {
    displayName: "Ana Souza",
    phone: "(11) 98765-5647",
    email: null,
    role: "staff",
    allUnits: false,
    unitIds: [ID],
    defaultUnitId: ID,
    panelAccess: false,
    permissions: [],
  };

  it("entrada recusa campo extra, papel contador e permissão desconhecida", () => {
    expect(memberInputSchema.safeParse(memberBody).success).toBe(true);
    expect(memberInputSchema.safeParse({ ...memberBody, extra: 1 }).success).toBe(false);
    expect(memberInputSchema.safeParse({ ...memberBody, role: "accountant" }).success).toBe(false);
    expect(memberInputSchema.safeParse({ ...memberBody, permissions: ["X"] }).success).toBe(false);
  });

  it("recusa e-mail malformado ou com mais de 254 caracteres", () => {
    expect(memberInputSchema.safeParse({ ...memberBody, email: "sem-arroba" }).success).toBe(false);
    expect(
      memberInputSchema.safeParse({ ...memberBody, email: `${"a".repeat(250)}@b.com` }).success,
    ).toBe(false);
    expect(memberInputSchema.safeParse({ ...memberBody, email: "a@b.com" }).success).toBe(true);
    expect(memberPatchSchema.safeParse({ email: "x" }).success).toBe(false);
  });

  it("patch exige confirmPhoneChange quando vem phone", () => {
    expect(memberPatchSchema.safeParse({ phone: "11987655647" }).success).toBe(false);
    expect(
      memberPatchSchema.safeParse({ phone: "11987655647", confirmPhoneChange: false }).success,
    ).toBe(false);
    expect(
      memberPatchSchema.safeParse({ phone: "11987655647", confirmPhoneChange: true }).success,
    ).toBe(true);
    expect(memberPatchSchema.safeParse({ displayName: "Ana" }).success).toBe(true);
    expect(memberPatchSchema.safeParse({ displayName: "Ana", extra: 1 }).success).toBe(false);
  });

  it("saída e criação são strict", () => {
    const member = {
      id: ID,
      displayName: "Ana Souza",
      phoneMasked: "•••• 5647",
      role: "staff",
      allUnits: false,
      unitIds: [ID],
      defaultUnitId: ID,
      panelAccess: false,
      permissions: [],
      status: "invited",
      invitedAt: "2026-11-23T12:00:00.000Z",
      deactivatedAt: null,
    };
    expect(memberSettingsSchema.safeParse(member).success).toBe(true);
    expect(memberSettingsSchema.safeParse({ ...member, extra: 1 }).success).toBe(false);
    expect(memberCreatedSchema.safeParse({ member, inviteText: "Oi" }).success).toBe(true);
    expect(memberCreatedSchema.safeParse({ member, inviteText: "Oi", x: 1 }).success).toBe(false);
  });
});

describe("contrato de categorias (F6c, RF07)", () => {
  const node = {
    id: ID,
    name: "Salários",
    parentId: null,
    kind: "expense",
    nature: "fixed",
    dreGroup: "pessoal",
    isSensitive: true,
    requiresQuantity: false,
    supportWords: [],
    origin: "system",
    status: "active",
  };

  it("categoria e árvore recusam campo extra", () => {
    expect(categorySettingsSchema.safeParse(node).success).toBe(true);
    expect(categorySettingsSchema.safeParse({ ...node, tenantId: ID }).success).toBe(false);
    const tree = { items: [{ ...node, children: [{ ...node, parentId: ID, origin: "company" }] }] };
    expect(categoryTreeSchema.safeParse(tree).success).toBe(true);
    expect(categoryTreeSchema.safeParse({ items: [{ ...node }] }).success).toBe(false);
    expect(categoryTreeSchema.safeParse({ ...tree, extra: 1 }).success).toBe(false);
  });

  it("subcategoria: entrada exige pai e palavras; natureza é opcional", () => {
    const input = { parentId: ID, name: "Diaristas", supportWords: ["diária"] };
    expect(subcategoryInputSchema.safeParse(input).success).toBe(true);
    expect(subcategoryInputSchema.safeParse({ ...input, nature: "variable" }).success).toBe(true);
    expect(subcategoryInputSchema.safeParse({ ...input, nature: "x" }).success).toBe(false);
    expect(subcategoryInputSchema.safeParse({ ...input, isSensitive: false }).success).toBe(false);
    expect(subcategoryInputSchema.safeParse({ name: "Sem pai", supportWords: [] }).success).toBe(
      false,
    );
  });

  it("subcategoria: o patch não aceita parentId nem campo extra", () => {
    expect(subcategoryPatchSchema.safeParse({ name: "Novo nome" }).success).toBe(true);
    expect(subcategoryPatchSchema.safeParse({ status: "inactive" }).success).toBe(true);
    expect(subcategoryPatchSchema.safeParse({ nature: null }).success).toBe(true);
    expect(subcategoryPatchSchema.safeParse({ parentId: ID }).success).toBe(false);
    expect(subcategoryPatchSchema.safeParse({ isSensitive: false }).success).toBe(false);
  });
});

describe("contrato de fornecedores (F6c, RF10)", () => {
  const supplier = {
    id: ID,
    name: "Frigorífico Alfa",
    aliases: ["alfa"],
    document: "•••.•••.789-01",
    documentKind: "cpf",
    status: "active",
    origin: "message",
    totalSpentCents: 12345,
    lastPurchaseOn: "2026-11-10",
  };

  it("fornecedor e lista recusam campo extra e dinheiro quebrado", () => {
    expect(supplierSettingsSchema.safeParse(supplier).success).toBe(true);
    expect(supplierSettingsSchema.safeParse({ ...supplier, tenantId: ID }).success).toBe(false);
    expect(supplierSettingsSchema.safeParse({ ...supplier, totalSpentCents: 1.5 }).success).toBe(
      false,
    );
    expect(supplierSettingsSchema.safeParse({ ...supplier, lastPurchaseOn: null }).success).toBe(
      true,
    );
    const list = { items: [supplier], from: "2026-11-01", to: "2026-11-30" };
    expect(supplierListSchema.safeParse(list).success).toBe(true);
    expect(supplierListSchema.safeParse({ ...list, extra: 1 }).success).toBe(false);
  });

  it("edição aceita só nome, documento, apelidos e status", () => {
    expect(supplierPatchSchema.safeParse({ name: "Novo nome", document: null }).success).toBe(true);
    expect(supplierPatchSchema.safeParse({ mergedIntoId: ID }).success).toBe(false);
    expect(supplierPatchSchema.safeParse({ aliases: Array(11).fill("a") }).success).toBe(false);
  });

  it("mesclagem: prévia só com a contagem do recorte e resultado sem total movido", () => {
    expect(mergeInputSchema.safeParse({ targetId: ID }).success).toBe(true);
    expect(mergeInputSchema.safeParse({ targetId: "x" }).success).toBe(false);
    expect(mergePreviewSchema.safeParse({ visibleEntries: 3 }).success).toBe(true);
    expect(mergeResultSchema.safeParse({ ok: true, target: supplier }).success).toBe(true);
    expect(mergeResultSchema.safeParse({ ok: true, target: supplier, moved: 9 }).success).toBe(
      false,
    );
  });
});
