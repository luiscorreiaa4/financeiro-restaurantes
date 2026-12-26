import { expect, it } from "vitest";
import { runSubscriptionJob } from "./queues";

it("recusa conteúdo no job e não expõe o erro nem o conteúdo ao esgotar tentativas", async () => {
  const logs: string[] = [];
  const write = (fields: Record<string, unknown>, message: string) =>
    logs.push(JSON.stringify([fields, message]));
  const deps = {
    logger: { info: write, error: write, warn: write },
    sweep: async () => {},
    processAccount: async () => {
      throw new Error("entrada-privada");
    },
  };
  const tenantId = "018cc708-3edc-7c90-b06e-61e09539743a";
  expect(await runSubscriptionJob({ tenantId, raw: "entrada-privada" }, false, deps)).toBe(
    "deadletter",
  );
  expect(await runSubscriptionJob({ tenantId }, false, deps)).toBe("failed");
  expect(await runSubscriptionJob({ tenantId }, true, deps)).toBe("failed");
  expect(logs).toHaveLength(2);
  expect(logs.join("")).not.toContain("entrada-privada");
});

it("esgotamento persistido vai direto à DLQ mesmo no primeiro processamento do novo job", async () => {
  const { BillingEffectExhausted } = await import("./queues");
  const write = () => {};
  const result = await runSubscriptionJob(
    { tenantId: "018cc708-3edc-7c90-b06e-61e09539743a" },
    false,
    {
      logger: { info: write, warn: write, error: write },
      sweep: async () => {},
      processAccount: async () => {
        throw new BillingEffectExhausted();
      },
    },
  );
  expect(result).toBe("deadletter");
});
