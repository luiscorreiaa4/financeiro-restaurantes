import { describe, expect, it } from "vitest";
import { matchCitedInactiveUnit, matchCitedPlace, resolveCitedPlace } from "./cited-place";
import type { SenderMembership } from "./sender";

const TENANT_A = "0190a1b2-0000-7000-8000-00000000000a";
const TENANT_B = "0190a1b2-0000-7000-8000-00000000000b";

type Unit = SenderMembership["tenantUnits"][number];

const unit = (id: string, name: string, aliases: string[], status: Unit["status"] = "active") =>
  ({ id, name, aliases, status }) satisfies Unit;

function membership(overrides: Partial<SenderMembership>): SenderMembership {
  return {
    membershipId: "m",
    tenantId: TENANT_A,
    tenantName: "Restaurante",
    userId: "u",
    userName: "Dono",
    role: "owner",
    status: "active",
    allUnits: true,
    unitIds: [],
    defaultUnitId: null,
    permissions: [],
    panelAccess: true,
    tenantUnitIds: [],
    tenantUnits: [],
    preferredAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    deactivatedAt: null,
    ...overrides,
  };
}

const centro = membership({
  membershipId: "m-centro",
  tenantId: TENANT_A,
  tenantName: "Bistrô Centro",
  tenantUnitIds: ["uA"],
  tenantUnits: [unit("uA", "Matriz", ["centro"])],
});
const praia = membership({
  membershipId: "m-praia",
  tenantId: TENANT_B,
  tenantName: "Bistrô Praia",
  tenantUnitIds: ["uB"],
  tenantUnits: [unit("uB", "Praia", ["litoral"])],
});

describe("resolveCitedPlace (RF11.R5): ausência, ambiguidade e citação", () => {
  const demo = membership({
    membershipId: "m-demo",
    tenantId: TENANT_A,
    tenantName: "Restaurante Demo",
    tenantUnitIds: ["uA"],
    tenantUnits: [unit("uA", "Praia", ["litoral"])],
  });
  const demo2 = (status: Unit["status"] = "active") =>
    membership({
      membershipId: "m-demo2",
      tenantId: TENANT_B,
      tenantName: "Restaurante Demo 2",
      tenantUnitIds: ["uB"],
      tenantUnits: [unit("uB", "Filial", ["litoral"], status)],
    });

  it("sem casamento é ausência, não ambiguidade", () => {
    expect(resolveCitedPlace("50 de carne", [demo, demo2()], demo)).toEqual({ kind: "none" });
  });

  it.each(["active", "inactive"] as const)(
    "apelido repetido entre empresas (segunda %s) é ambíguo com qualquer preferida",
    (status) => {
      const other = demo2(status);
      for (const current of [demo, other])
        expect(resolveCitedPlace("50 no litoral", [demo, other], current)).toEqual({
          kind: "ambiguous",
        });
    },
  );

  it("o nome da empresa no texto desfaz a ambiguidade", () => {
    const other = demo2();
    expect(resolveCitedPlace("50 no litoral do restaurante demo 2", [demo, other], demo)).toEqual({
      kind: "cited",
      membership: other,
      unitId: "uB",
    });
    expect(resolveCitedPlace("50 no litoral do restaurante demo", [demo, other], other)).toEqual({
      kind: "cited",
      membership: demo,
      unitId: "uA",
    });
  });

  it.each(["Bar", "Sabor", "Restaurante"])(
    'nome de empresa só com palavras comuns ("%s") não desfaz o empate (DE-26)',
    (tenantName) => {
      const common = membership({ ...demo2(), tenantName });
      const text = `50 de cerveja pro ${tenantName.toLowerCase()} no litoral`;
      // "restaurante demo" só é distintivo quando a outra empresa não se chama "Restaurante".
      for (const current of [demo, common]) {
        expect(resolveCitedPlace(text, [demo, common], current)).toEqual({ kind: "ambiguous" });
        expect(
          resolveCitedPlace(`${text} do restaurante demo`, [demo, common], current),
        ).toMatchObject({ kind: "cited", membership: demo, unitId: "uA" });
      }
    },
  );

  it("devolve a unidade citada, inclusive a inativa", () => {
    const only = demo2("inactive");
    expect(resolveCitedPlace("50 na filial", [demo, only], demo)).toEqual({
      kind: "cited",
      membership: only,
      unitId: "uB",
    });
  });
});

describe("matchCitedInactiveUnit (RF04.CA03)", () => {
  const closed = membership({
    ...praia,
    tenantUnits: [unit("uB", "Praia", ["litoral"], "inactive")],
  });

  it("acha o apelido da unidade inativa e leva à empresa dela", () => {
    expect(matchCitedInactiveUnit("50 no litoral", [centro, closed], centro)).toEqual({
      membership: closed,
      unitId: "uB",
    });
  });

  it("apelido que também é de uma unidade ativa é ambíguo", () => {
    const both = membership({
      tenantUnits: [unit("u1", "Matriz", ["loja"]), unit("u2", "Praia", ["loja"], "inactive")],
    });
    expect(matchCitedInactiveUnit("50 na loja", [both], both)).toBeNull();
  });

  it("o termo mais longo vence o que está contido nele", () => {
    const old = membership({
      tenantUnits: [unit("u1", "Matriz", []), unit("u2", "Matriz Antiga", [], "inactive")],
    });
    expect(matchCitedInactiveUnit("50 na matriz antiga", [old], old)?.unitId).toBe("u2");
    expect(matchCitedInactiveUnit("50 na matriz", [old], old)).toBeNull();
  });

  it("inativa fora do acesso do vínculo não conta", () => {
    const restricted = membership({ ...closed, allUnits: false, unitIds: [] });
    expect(matchCitedInactiveUnit("50 no litoral", [restricted], restricted)).toBeNull();
  });
});

describe("matchCitedPlace", () => {
  it("o apelido de uma unidade da outra empresa leva a mensagem para ela", () => {
    expect(matchCitedPlace("gastei 50 no litoral", [centro, praia], centro)).toEqual({
      membership: praia,
      unitId: "uB",
    });
  });

  it("ignora caixa, acento e pontuação", () => {
    expect(matchCitedPlace("Gastei 50 no LITORAL!", [centro, praia], centro)?.membership).toBe(
      praia,
    );
    expect(matchCitedPlace("gastei 50 em Bistrô Praia.", [centro, praia], centro)?.membership).toBe(
      praia,
    );
  });

  it("só casa palavra inteira", () => {
    expect(matchCitedPlace("litoralzinho 50", [centro, praia], centro)).toBeNull();
  });

  it("apelido que existe nas duas empresas é ambíguo e não troca nada", () => {
    const praiaComCentro = membership({
      ...praia,
      tenantUnits: [unit("uB", "Praia", ["litoral", "centro"])],
    });
    expect(matchCitedPlace("gastei 50 no centro", [centro, praiaComCentro], centro)).toBeNull();
  });

  it("citar a unidade da própria empresa padrão não troca de empresa", () => {
    expect(matchCitedPlace("gastei 50 no centro", [centro, praia], centro)).toEqual({
      membership: centro,
      unitId: "uA",
    });
  });

  it("unidade a que o vínculo não tem acesso não conta", () => {
    const restrito = membership({
      ...praia,
      allUnits: false,
      unitIds: ["uOutra"],
      tenantUnitIds: ["uB", "uOutra"],
      tenantUnits: [unit("uB", "Praia", ["litoral"]), unit("uOutra", "Cozinha", [])],
    });
    expect(matchCitedPlace("gastei 50 no litoral", [centro, restrito], centro)).toBeNull();
  });

  it("unidade inativa não conta", () => {
    const inativa = membership({
      ...praia,
      tenantUnits: [unit("uB", "Praia", ["litoral"], "inactive")],
    });
    expect(matchCitedPlace("gastei 50 no litoral", [centro, inativa], centro)).toBeNull();
  });

  it("sem citação não troca nada", () => {
    expect(matchCitedPlace("paguei 200 de carne", [centro, praia], centro)).toBeNull();
  });

  it("nome de empresa que é prefixo do nome de outra não deixa a citação ambígua", () => {
    const demo = membership({
      membershipId: "m-demo",
      tenantId: TENANT_A,
      tenantName: "Restaurante Demo",
      tenantUnits: [unit("uA", "Matriz", [])],
      tenantUnitIds: ["uA"],
    });
    const demo2 = membership({
      membershipId: "m-demo2",
      tenantId: TENANT_B,
      tenantName: "Restaurante Demo 2",
      tenantUnits: [unit("uB", "Filial", [])],
      tenantUnitIds: ["uB"],
    });
    expect(
      matchCitedPlace("gastei 50 no restaurante demo 2", [demo, demo2], demo)?.membership,
    ).toBe(demo2);
    expect(matchCitedPlace("gastei 50 no restaurante demo", [demo, demo2], demo2)?.membership).toBe(
      demo,
    );
  });

  it("duas empresas citadas na mesma mensagem é ambíguo", () => {
    expect(matchCitedPlace("50 no litoral e 30 no centro", [centro, praia], centro)).toBeNull();
  });

  describe("nome de empresa só com palavras comuns do ramo (DE-26)", () => {
    const bar = membership({
      membershipId: "m-bar",
      tenantId: TENANT_B,
      tenantName: "Bar",
      tenantUnitIds: ["uBar"],
      tenantUnits: [unit("uBar", "Orla", ["beira-mar"])],
    });

    it('"Bar" sozinho não leva a mensagem para a empresa', () => {
      expect(matchCitedPlace("cerveja pro bar 200", [centro, bar], centro)).toBeNull();
    });

    it("o apelido de uma unidade da mesma empresa continua valendo", () => {
      expect(matchCitedPlace("gastei 50 na beira-mar", [centro, bar], centro)).toEqual({
        membership: bar,
        unitId: "uBar",
      });
    });

    it('nome com palavra própria ("Bar do Zé") continua casando', () => {
      const ze = membership({ ...bar, membershipId: "m-ze", tenantName: "Bar do Zé" });
      expect(matchCitedPlace("gastei 50 no bar do Zé", [centro, ze], centro)?.membership).toBe(ze);
    });
  });
});
