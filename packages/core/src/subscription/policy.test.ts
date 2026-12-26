import { describe, expect, it } from "vitest";
import { extendTrial } from "../internal/effective-limits";
import type { Actor, Role } from "../permissions/permissions";
import {
  type AccountAuthority,
  type AccountIntent,
  type AccountSnapshot,
  decideAccountAction,
  type EffectiveAccount,
  effectiveAccount,
} from "./index";

const start = new Date("2026-01-01T12:00:00Z");
const end = new Date("2026-01-15T12:00:00Z");
const trial = {
  status: "active",
  restrictionReason: null,
  canceledAt: null,
  billing: { kind: "trial", trialStartedAt: start, trialEndsAt: end },
} as const satisfies AccountSnapshot;
const contract = {
  ...trial,
  billing: {
    kind: "contract",
    plan: "essential",
    billingCycle: "monthly",
    contractedUnits: 1,
    oldestOpenDueOn: "2026-01-01",
  },
} as const satisfies AccountSnapshot;
const canceled = {
  ...contract,
  status: "canceled",
  canceledAt: new Date("2026-01-02T02:55:00Z"),
} as const satisfies AccountSnapshot;

describe("situação calculada no instante da ação (RF01.R16, RF37)", () => {
  it.each([
    ["2026-01-15T11:59:59.999Z", "active", null],
    ["2026-01-15T12:00:00Z", "read_only", "trial_expired"],
    ["2026-01-15T12:00:00.001Z", "read_only", "trial_expired"],
  ])(
    "teste em %s resulta em %s mesmo com a primeira cobrança pendente",
    (at, status, restrictionReason) => {
      for (const kind of ["trial", "pending"] as const) {
        expect(
          effectiveAccount({ ...trial, billing: { ...trial.billing, kind } }, new Date(at)),
        ).toMatchObject({ status, restrictionReason });
      }
    },
  );

  it.each([null, start, new Date(0), new Date(Number.NaN)])(
    "recusa fim ausente ou incoerente (%s)",
    (trialEndsAt) => {
      expect(
        effectiveAccount({ ...trial, billing: { ...trial.billing, trialEndsAt } }, start),
      ).toMatchObject({
        status: "read_only",
        restrictionReason: "inconsistent",
      });
    },
  );

  it("recusa estado incompleto ou incoerente, mesmo com status ativo", () => {
    for (const billing of [
      { kind: "unresolved" },
      { ...trial.billing, trialStartedAt: null },
      { ...trial.billing, trialStartedAt: new Date("2026-01-02T00:00:00Z") },
      { ...contract.billing, oldestOpenDueOn: "2026-02-30" },
      { ...contract.billing, contractedUnits: 0 },
      { ...contract.billing, plan: "desconhecido" as never },
    ] as const) {
      expect(effectiveAccount({ ...trial, billing }, start)).toMatchObject({
        status: "read_only",
        restrictionReason: "inconsistent",
      });
    }
    expect(effectiveAccount(trial, new Date(Number.NaN)).status).toBe("read_only");
  });

  it("extensão válida só retira o bloqueio de teste vencido", () => {
    const result = extendTrial(end, end, 7);
    if (!result.ok) throw new Error("Extensão inválida");
    const extended = {
      ...trial,
      status: "read_only",
      billing: { ...trial.billing, trialEndsAt: result.value },
    } as const;
    expect(effectiveAccount({ ...extended, restrictionReason: "trial_expired" }, end).status).toBe(
      "active",
    );
    for (const restrictionReason of [null, "unknown", "inconsistent", "overdue"] as const) {
      expect(effectiveAccount({ ...extended, restrictionReason }, end).status).toBe("read_only");
    }
  });

  it.each([
    ["2026-01-02T02:59:59.999Z", "active", "up_to_date"],
    ["2026-01-02T03:00:00Z", "active", "pending"],
    ["2026-01-09T02:59:59.999Z", "active", "pending"],
    ["2026-01-09T03:00:00Z", "read_only", "overdue"],
  ])("considera o vencimento civil mais antigo em São Paulo (%s)", (at, status, paymentStatus) => {
    expect(effectiveAccount(contract, new Date(at))).toMatchObject({ status, paymentStatus });
  });

  it("confirmação e pagamento atualizam o acesso na hora, sem apagar outra dívida ou bloqueio", () => {
    const paid = {
      ...contract,
      status: "read_only",
      billing: { ...contract.billing, oldestOpenDueOn: null },
    } as const;
    for (const restrictionReason of ["trial_expired", "overdue"] as const) {
      expect(effectiveAccount({ ...paid, restrictionReason }, end)).toMatchObject({
        status: "active",
        paymentStatus: "up_to_date",
        restrictionReason: null,
      });
    }
    expect(effectiveAccount({ ...paid, restrictionReason: "unknown" }, end).status).toBe(
      "read_only",
    );
    expect(
      effectiveAccount({ ...paid, restrictionReason: "overdue", billing: contract.billing }, end),
    ).toMatchObject({ status: "read_only", restrictionReason: "overdue" });
  });

  it("a reversão não perdoa a fatura e não reinicia o teste", () => {
    expect(effectiveAccount(canceled, end).status).toBe("canceled");
    const reversed = { ...canceled, status: "active", canceledAt: null } as const;
    expect(effectiveAccount(reversed, end).restrictionReason).toBe("overdue");
    expect(effectiveAccount({ ...reversed, billing: trial.billing }, end).restrictionReason).toBe(
      "trial_expired",
    );
  });
});

const actor = (role: Role): Actor => ({ role, permissions: [], units: "all", panelAccess: true });
const owner = actor("owner");
const restricted = { kind: "owner_no_unit" } as const;
const system = { kind: "system" } as const;
function check(
  account: EffectiveAccount,
  who: AccountAuthority,
  intents: readonly AccountIntent[],
  allowed: boolean,
) {
  for (const intent of intents) {
    expect(decideAccountAction(account, who, intent).allowed, intent).toBe(allowed);
  }
}

describe("decisões de conta antes das permissões e do recorte da operação", () => {
  it("separa escrita, leitura, exportação e gestão comercial por papel", () => {
    const account = effectiveAccount(trial, start);
    check(account, owner, ["business_write", "subscription", "support_grant", "full_export"], true);
    for (const role of ["manager", "staff", "accountant"] as const) {
      check(
        account,
        actor(role),
        [
          "subscription",
          "regularize",
          "reverse",
          "full_export",
          "support_grant",
          "support_revoke",
          "close",
          "technical_record",
        ],
        false,
      );
    }
    check(account, actor("accountant"), ["read", "export"], true);
    check(account, actor("accountant"), ["business_write", "channel_query"], false);
    check(account, actor("staff"), ["export", "channel_query"], false);
    check(account, actor("manager"), ["business_write"], true);
    check(account, owner, ["reverse", "close", "purge_files"], false);
  });

  it("somente leitura preserva consulta autorizada, exportação, revogação e regularização", () => {
    const account = effectiveAccount(contract, end);
    check(
      account,
      owner,
      [
        "read",
        "channel_query",
        "export",
        "full_export",
        "subscription",
        "regularize",
        "support_revoke",
        "support",
      ],
      true,
    );
    check(account, owner, ["business_write", "support_grant", "reactivate_unit"], false);
    check(account, actor("manager"), ["read", "channel_query"], true);
    check(account, actor("manager"), ["business_write", "export"], false);
    check(account, { ...actor("manager"), permissions: ["EXPORTAR_DADOS"] }, ["export"], true);
    check(account, system, ["technical_record"], true);
    check(
      account,
      system,
      ["business_write", "read", "subscription", "close", "purge_files"],
      false,
    );
  });

  it("permite ao dono sem unidade somente as operações próprias do vínculo", () => {
    const account = effectiveAccount(trial, start);
    check(account, restricted, ["subscription", "full_export", "support", "reactivate_unit"], true);
    check(
      account,
      restricted,
      ["read", "export", "business_write", "channel_query", "support_grant"],
      false,
    );
    check(effectiveAccount(trial, end), restricted, ["reactivate_unit"], false);
  });

  it("não confere autoridade de dono a um tipo desconhecido ou sem vínculo", () => {
    check(
      effectiveAccount(trial, start),
      { kind: "no_membership" } as never,
      ["subscription", "change_plan", "cancel", "full_export"],
      false,
    );
  });

  it.each([
    ["2026-01-02T02:55:00Z", 0],
    ["2026-02-01T02:59:59Z", 30],
    ["2026-03-26T03:00:00Z", 84],
    ["2026-04-02T02:59:59.999Z", 90],
    ["2026-04-02T03:00:00Z", 91],
  ] as const)("cancelamento em São Paulo até o fim de D90 (%s)", (at, day) => {
    const account = effectiveAccount(canceled, new Date(at));
    expect(account).toMatchObject({ status: "canceled", cancellationDay: day });
    check(account, owner, ["read", "export", "full_export", "subscription"], day <= 90);
    check(account, owner, ["reverse", "support", "support_revoke", "delivery"], true);
    for (const who of [actor("manager"), actor("staff"), actor("accountant"), restricted, system]) {
      check(account, who, ["support_revoke", "support_grant"], false);
    }
    check(account, restricted, ["reverse", "delivery"], true);
    check(
      account,
      owner,
      [
        "channel_query",
        "business_write",
        "change_plan",
        "cancel",
        "regularize",
        "support_grant",
        "close",
      ],
      false,
    );
    check(account, actor("manager"), ["read", "export", "delivery", "reverse", "support"], false);
    check(account, system, ["close"], false);
    check(account, { kind: "system", deliveryVerified: true }, ["close"], day >= 91);
  });

  it("cancelamento sem data válida ou divergente não reabre acesso nem permite eliminar", () => {
    for (const snapshot of [
      { ...canceled, canceledAt: null },
      { ...canceled, canceledAt: new Date(Number.NaN) },
      { ...canceled, canceledAt: new Date("2026-02-01T03:00:00Z") },
      { ...canceled, status: "active" },
    ] as const) {
      const account = effectiveAccount(snapshot, end);
      check(account, owner, ["read", "business_write", "full_export"], false);
      check(account, { kind: "system", deliveryVerified: true }, ["close"], false);
    }
  });

  it("encerramento é terminal até com cancelamento antigo, salvo limpeza técnica", () => {
    const account = effectiveAccount(
      { ...canceled, status: "closed" },
      new Date("2027-01-01T00:00:00Z"),
    );
    expect(account.status).toBe("closed");
    check(
      account,
      owner,
      [
        "read",
        "business_write",
        "subscription",
        "reverse",
        "regularize",
        "full_export",
        "delivery",
        "support",
        "support_revoke",
        "support_grant",
        "purge_files",
      ],
      false,
    );
    check(account, system, ["technical_record", "close"], false);
    check(account, system, ["purge_files"], true);
  });
});
