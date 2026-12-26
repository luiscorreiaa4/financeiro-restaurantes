import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FullMe } from "@/lib/api/me-contract";
import { meFixture } from "@/lib/api/me-fixture";
import Page from "./page";

const session = vi.hoisted(() => ({ me: undefined as unknown }));
vi.mock("@/lib/auth/session", () => ({ requireCurrentSession: async () => session.me }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));

/** Destino de `/`: roda o componente de servidor que decide, dentro do `<Suspense>` da página. */
async function destination(context: Partial<FullMe["context"]>): Promise<string> {
  session.me = meFixture({ context: { ...meFixture().context, ...context } });
  const home = (Page() as ReactElement<{ children: ReactElement }>).props.children;
  try {
    await (home.type as () => Promise<unknown>)();
  } catch (error) {
    return (error as Error).message;
  }
  return "sem redirecionamento";
}

beforeEach(() => {
  session.me = undefined;
});

describe("início do painel", () => {
  it("depois de D90 leva o dono à assinatura (RF37.R6)", async () => {
    const allowedActions = ["panel:access", "subscription:manage", "support:grant"];
    expect(await destination({ accountStatus: "canceled", allowedActions })).toBe(
      "redirect:/configuracoes/assinatura",
    );
  });

  it("conta cancelada até D90 segue no dashboard", async () => {
    expect(await destination({ accountStatus: "canceled" })).toBe("redirect:/dashboard");
  });

  it("lançador vai à lista de lançamentos", async () => {
    expect(
      await destination({ role: "staff", allowedActions: ["entry:view", "panel:access"] }),
    ).toBe("redirect:/lancamentos");
  });
});
