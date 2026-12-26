import { randomBytes, scrypt } from "node:crypto";
import { ACCOUNTANT_PAYROLL_NOTICE_ACTION, SIGNUP_DEFAULTS, TRIAL_DAYS } from "@app/core";
import { eq } from "drizzle-orm";
import {
  accounts,
  auditLog,
  memberships,
  membershipUnits,
  paymentMethods,
  salesChannels,
  subscriptions,
  tenants,
  units,
  users,
} from "../schema";
import type { Database } from "./client";

export class DevSeedInProductionError extends Error {
  constructor() {
    super("O seed de desenvolvimento não roda com NODE_ENV=production");
    this.name = "DevSeedInProductionError";
  }
}

/** Telefones do seed, em E.164 canônico. O chat aceita também a forma sem o 9º dígito. */
export const DEV_PHONES = {
  owner: "+5511987650001",
  manager: "+5511987650002",
  staff: "+5511987650003",
  /** Está em dois restaurantes; o vínculo com o Demo é o mais antigo. */
  twoRestaurants: "+5511987650004",
  /** Teve o acesso ao Demo retirado. */
  deactivated: "+5511987650005",
} as const;

/** E-mails do seed para entrar no painel (código de acesso ou senha). */
export const DEV_EMAILS = {
  owner: "dono@demo.dev",
  manager: "gerente@demo.dev",
  staff: "atendente@demo.dev",
  twoRestaurants: "dona.dos.dois@demo.dev",
  deactivated: "ex.funcionario@demo.dev",
  /** Contadora sem celular: entra só pelo painel e o canal a ignora (DD-20, DE-26). */
  accountant: "contadora@demo.dev",
} as const;

/** Senha conhecida do Dono Demo, **só de desenvolvimento** (o seed recusa produção). */
export const DEV_PASSWORD = "demo12345";

/**
 * Hash no formato do Better Auth (`@better-auth/utils/password`): scrypt N=16384, r=16, p=1,
 * 64 bytes, sal de 16 bytes em hex, senha em NFKC; `sal:chave`. O teste de login da API
 * (`auth-login.int.test.ts`) confere que o Better Auth aceita este hash.
 */
function hashDevPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize("NFKC"),
      salt,
      64,
      { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 },
      (error, key) => (error ? reject(error) : resolve(`${salt}:${key.toString("hex")}`)),
    );
  });
}

const DEMO = "0190a000-0000-7000-8000-000000000001";
const DEMO_2 = "0190a000-0000-7000-8000-000000000002";

const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;

/**
 * Dados fixos para conversar pelo `pnpm dev:chat`: dois restaurantes e usuários que exercitam
 * papéis, dois restaurantes, acesso desativado e o 9º dígito. Idempotente (ids fixos) e só para
 * desenvolvimento. Usa o papel administrativo, que não é sujeito a RLS.
 */
export async function seedDevData(db: Database, nodeEnv: string): Promise<void> {
  if (nodeEnv === "production") throw new DevSeedInProductionError();

  await db.transaction(async (tx) => {
    const trialStartedAt = new Date();
    const trialEndsAt = new Date(trialStartedAt.getTime() + TRIAL_DAYS * 86_400_000);
    const added = await tx
      .insert(tenants)
      .values([
        { id: DEMO, name: "Restaurante Demo", trialStartedAt, trialEndsAt },
        { id: DEMO_2, name: "Restaurante Demo 2", trialStartedAt, trialEndsAt },
      ])
      .onConflictDoNothing()
      .returning({ tenantId: tenants.id });
    if (added.length) await tx.insert(subscriptions).values(added);
  });

  await db
    .insert(units)
    .values([
      { id: id(11), tenantId: DEMO, name: "Matriz", aliases: ["centro"], city: "Maceió", uf: "AL" },
      { id: id(13), tenantId: DEMO, name: "Praia", aliases: ["litoral"], city: "Maceió", uf: "AL" },
      { id: id(12), tenantId: DEMO_2, name: "Filial", city: "Recife", uf: "PE" },
    ])
    .onConflictDoNothing();

  await db
    .insert(users)
    .values([
      { id: id(21), name: "Dono Demo", phoneE164: DEV_PHONES.owner },
      { id: id(22), name: "Gerente Demo", phoneE164: DEV_PHONES.manager },
      { id: id(23), name: "Atendente Demo", phoneE164: DEV_PHONES.staff },
      { id: id(24), name: "Dona dos Dois", phoneE164: DEV_PHONES.twoRestaurants },
      { id: id(25), name: "Ex-funcionário", phoneE164: DEV_PHONES.deactivated },
      // Sem celular de propósito: o contador existe só com e-mail (DD-20).
      { id: id(26), name: "Contadora Demo", phoneE164: null },
    ])
    .onConflictDoNothing();

  // E-mail verificado em todos (bancos semeados antes da F1a também ganham o e-mail).
  const emails: [number, string][] = [
    [21, DEV_EMAILS.owner],
    [22, DEV_EMAILS.manager],
    [23, DEV_EMAILS.staff],
    [24, DEV_EMAILS.twoRestaurants],
    [25, DEV_EMAILS.deactivated],
    [26, DEV_EMAILS.accountant],
  ];
  for (const [n, email] of emails) {
    await db
      .update(users)
      .set({ email, emailVerified: true })
      .where(eq(users.id, id(n)));
  }
  // Senha do Dono Demo (login "Entrar com senha"); os demais entram por código.
  await db
    .insert(accounts)
    .values({
      id: id(51),
      accountId: id(21),
      providerId: "credential",
      userId: id(21),
      password: await hashDevPassword(DEV_PASSWORD),
    })
    .onConflictDoNothing();

  // [PROVISÓRIO – P07] mesmos cadastros de uma conta nova (SIGNUP_DEFAULTS). As taxas abaixo
  // valem só no desenvolvimento, para o chat ter o que calcular.
  const DEV_FEES: Readonly<Record<string, number>> = { Débito: 150, Crédito: 320, iFood: 2300 };
  const defaults = (tenant: string, base: number) => ({
    payments: SIGNUP_DEFAULTS.paymentMethods.map((method, index) => ({
      id: id(base + index),
      tenantId: tenant,
      ...method,
      feePercentBp: DEV_FEES[method.name] ?? method.feePercentBp,
    })),
    channels: SIGNUP_DEFAULTS.salesChannels.map((channel, index) => ({
      id: id(base + 10 + index),
      tenantId: tenant,
      ...channel,
      feePercentBp: DEV_FEES[channel.name] ?? channel.feePercentBp,
    })),
  });
  for (const [tenant, base] of [
    [DEMO, 100],
    [DEMO_2, 200],
  ] as const) {
    const { payments, channels } = defaults(tenant, base);
    await db.insert(paymentMethods).values(payments).onConflictDoNothing();
    await db.insert(salesChannels).values(channels).onConflictDoNothing();
    // Canal padrão da receita de cada unidade: o Salão (RF04.R6).
    await db
      .update(units)
      .set({ defaultSalesChannelId: id(base + 10) })
      .where(eq(units.tenantId, tenant));
  }

  const earlier = new Date("2026-01-01T12:00:00Z");
  const later = new Date("2026-06-01T12:00:00Z");
  // Dono e "dona dos dois" têm TODAS as unidades; gerente e atendente, uma lista (RF05.R5).
  await db
    .insert(memberships)
    .values([
      {
        id: id(31),
        tenantId: DEMO,
        userId: id(21),
        role: "owner",
        allUnits: true,
        defaultUnitId: id(11),
        panelAccess: true,
        createdAt: earlier,
      },
      {
        id: id(32),
        tenantId: DEMO,
        userId: id(22),
        role: "manager",
        defaultUnitId: id(11),
        panelAccess: true,
        createdAt: earlier,
      },
      {
        id: id(33),
        tenantId: DEMO,
        userId: id(23),
        role: "staff",
        defaultUnitId: id(11),
        createdAt: earlier,
      },
      {
        id: id(34),
        tenantId: DEMO,
        userId: id(24),
        role: "owner",
        allUnits: true,
        defaultUnitId: id(11),
        panelAccess: true,
        createdAt: earlier,
      },
      {
        id: id(35),
        tenantId: DEMO_2,
        userId: id(24),
        role: "owner",
        allUnits: true,
        panelAccess: true,
        createdAt: later,
      },
      {
        id: id(36),
        tenantId: DEMO,
        userId: id(25),
        role: "staff",
        status: "deactivated",
        defaultUnitId: id(11),
        createdAt: earlier,
        deactivatedAt: later,
      },
      // A contadora vê as duas empresas, só lê e entra pelo painel (RF36, DD-03).
      {
        id: id(37),
        tenantId: DEMO,
        userId: id(26),
        role: "accountant",
        allUnits: true,
        panelAccess: true,
        createdAt: earlier,
      },
      {
        id: id(38),
        tenantId: DEMO_2,
        userId: id(26),
        role: "accountant",
        allUnits: true,
        panelAccess: true,
        createdAt: earlier,
      },
    ])
    .onConflictDoNothing();

  // Aceite do aviso de folha que cada dono deu ao convidar a contadora (RF36.CA03).
  await db
    .insert(auditLog)
    .values(
      [
        { id: id(61), tenantId: DEMO, actorId: id(21) },
        { id: id(62), tenantId: DEMO_2, actorId: id(24) },
      ].map((notice) => ({
        ...notice,
        action: ACCOUNTANT_PAYROLL_NOTICE_ACTION,
        target: id(26),
        metadata: { payrollNoticeAcceptedAt: earlier.toISOString() },
        createdAt: earlier,
      })),
    )
    .onConflictDoNothing();

  await db
    .insert(membershipUnits)
    .values([
      { id: id(41), tenantId: DEMO, membershipId: id(32), unitId: id(11) },
      { id: id(42), tenantId: DEMO, membershipId: id(32), unitId: id(13) },
      { id: id(43), tenantId: DEMO, membershipId: id(33), unitId: id(11) },
      { id: id(44), tenantId: DEMO, membershipId: id(36), unitId: id(11) },
    ])
    .onConflictDoNothing();
}
