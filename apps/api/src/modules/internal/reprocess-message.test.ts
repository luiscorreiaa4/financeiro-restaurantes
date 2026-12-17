import { describe, expect, it } from "vitest";
import { InMemoryQueue } from "../../infra/in-memory-queue";
import { createReprocessMessage, ReprocessEnqueueError } from "./reprocess-message";

const requeued = {
  kind: "requeued",
  waMessageId: "wamid.1",
  tenantId: null,
  previousError: "X",
} as const;

function setup(revert: () => Promise<boolean>) {
  const queue = new InMemoryQueue();
  const reverted: Array<[string, string | null]> = [];
  const reprocess = createReprocessMessage({
    queue,
    admin: {
      requeueFailed: async () => requeued,
      revertRequeue: async (id, error) => {
        reverted.push([id, error]);
        return revert();
      },
    },
  });
  return { queue, reverted, reprocess };
}

describe("reprocessar mensagem: job que a fila recusa por já existir (`jobId` nulo)", () => {
  const busyJob = { queue: "process-inbound", payload: {}, singletonKey: "wamid.1" } as const;

  it("a volta a `failed` pegou: `busy`", async () => {
    const { queue, reverted, reprocess } = setup(async () => true);
    queue.jobs.push(busyJob);
    expect(await reprocess("m1", "u1")).toBe("busy");
    expect(reverted).toEqual([["m1", "X"]]);
  });

  it("a volta não pegou (o job pendente já reivindicou a mensagem): `requeued`", async () => {
    const { queue, reprocess } = setup(async () => false);
    queue.jobs.push(busyJob);
    expect(await reprocess("m1", "u1")).toBe("requeued");
  });

  it('a volta falhou: erro com `reverted: "error"`', async () => {
    const { queue, reprocess } = setup(async () => {
      throw new Error("banco fora");
    });
    queue.jobs.push(busyJob);
    await expect(reprocess("m1", "u1")).rejects.toMatchObject({
      name: "ReprocessEnqueueError",
      reverted: "error",
    });
  });
});

describe("reprocessar mensagem: fila com erro", () => {
  it("reverte e informa se a mensagem voltou a `failed`", async () => {
    for (const [back, expected] of [
      [true, true],
      [false, false],
    ] as const) {
      const { queue, reprocess } = setup(async () => back);
      queue.failWith = new Error("fila fora do ar");
      const error = await reprocess("m1", "u1").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ReprocessEnqueueError);
      expect((error as ReprocessEnqueueError).reverted).toBe(expected);
    }
  });

  it("job aceito: `requeued`, sem reverter", async () => {
    const { reverted, reprocess } = setup(async () => true);
    expect(await reprocess("m1", "u1")).toBe("requeued");
    expect(reverted).toEqual([]);
  });
});
