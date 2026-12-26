import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { FullMe } from "@/lib/api/me-contract";
import { SettingsIndex } from "./settings-pages";

const meWith = (allowedActions: string[]) => ({ context: { allowedActions } }) as unknown as FullMe;

describe("índice das configurações", () => {
  it("o dono vê o cartão do acesso do suporte", () => {
    render(<SettingsIndex me={meWith(["catalog:view", "support:grant"])} />);
    expect(screen.getByRole("link", { name: /Acesso do suporte/ }).getAttribute("href")).toBe(
      "/configuracoes/acesso-do-suporte",
    );
  });

  it("o gerente não vê o cartão (a ação é só do dono)", () => {
    render(<SettingsIndex me={meWith(["catalog:view", "user:view"])} />);
    expect(screen.queryByRole("link", { name: /Acesso do suporte/ })).toBeNull();
  });

  it("quem tem subscription:manage vê o cartão de assinatura", () => {
    render(<SettingsIndex me={meWith(["catalog:view", "subscription:manage"])} />);
    expect(screen.getByRole("link", { name: /Assinatura/ }).getAttribute("href")).toBe(
      "/configuracoes/assinatura",
    );
  });

  it("quem não tem subscription:manage não vê o cartão de assinatura", () => {
    render(<SettingsIndex me={meWith(["catalog:view", "user:view"])} />);
    expect(screen.queryByRole("link", { name: /Assinatura/ })).toBeNull();
  });
});
