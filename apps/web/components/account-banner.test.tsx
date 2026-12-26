import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AccountBanner, isLimitedAccess } from "./account-banner";

describe("faixa da situação da conta", () => {
  it("read_only mostra a faixa de somente leitura", () => {
    render(<AccountBanner status="read_only" userRole="manager" />);

    expect(screen.getByRole("status")).toHaveTextContent("somente leitura");
    expect(screen.queryByRole("link", { name: "Ver assinatura" })).not.toBeInTheDocument();
  });

  it("read_only mostra link para assinatura apenas para o dono", () => {
    render(<AccountBanner status="read_only" userRole="owner" />);

    const link = screen.getByRole("link", { name: "Ver assinatura" });
    expect(link).toHaveAttribute("href", "/configuracoes/assinatura");
    expect(link.className).toContain("pointer-coarse:min-h-11");
    expect(link.className).toContain("pointer-coarse:min-w-11");
    expect(link.className.split(/\s+/)).not.toContain("min-h-11");
  });

  it("read_only não mostra link de assinatura para lançador nem contador", () => {
    const { rerender } = render(<AccountBanner status="read_only" userRole="staff" />);
    expect(screen.queryByRole("link", { name: "Ver assinatura" })).not.toBeInTheDocument();

    rerender(<AccountBanner status="read_only" userRole="accountant" />);
    expect(screen.queryByRole("link", { name: "Ver assinatura" })).not.toBeInTheDocument();
  });

  it("canceled mostra a faixa e o link de assinatura para o dono", () => {
    render(<AccountBanner status="canceled" userRole="owner" />);

    expect(screen.getByRole("status")).toHaveTextContent("Conta cancelada");
    const link = screen.getByRole("link", { name: "Ver assinatura" });
    expect(link).toHaveAttribute("href", "/configuracoes/assinatura");
    expect(link.className).toContain("pointer-coarse:min-h-11");
    expect(link.className.split(/\s+/)).not.toContain("min-h-11");
  });

  it("canceled não mostra faixa a quem não é dono", () => {
    const { rerender } = render(<AccountBanner status="canceled" userRole="manager" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    rerender(<AccountBanner status="canceled" userRole="staff" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    rerender(<AccountBanner status="canceled" userRole="accountant" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("remove a faixa quando a casca atualiza de read_only para active após contratação", () => {
    const { rerender } = render(<AccountBanner status="read_only" userRole="owner" />);
    expect(screen.getByRole("status")).toHaveTextContent("somente leitura");

    rerender(<AccountBanner status="active" userRole="owner" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("conta ativa ou encerrada não mostra faixa", () => {
    const { rerender } = render(<AccountBanner status="active" userRole="owner" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    rerender(<AccountBanner status="closed" userRole="owner" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  const LIMITED = ["panel:access", "subscription:manage", "support:grant"];
  const FULL = [...LIMITED, "entry:view", "export:data"];

  it("depois de D90 o aviso do dono não promete consulta nem 90 dias, e leva à assinatura", () => {
    render(<AccountBanner status="canceled" userRole="owner" allowedActions={LIMITED} />);

    const banner = screen.getByRole("status");
    expect(banner).toHaveTextContent("O prazo para consultar e exportar os dados terminou");
    expect(banner).not.toHaveTextContent(/90 dias|ainda pode/);
    expect(screen.getByRole("link", { name: "Ver assinatura" })).toHaveAttribute(
      "href",
      "/configuracoes/assinatura",
    );
  });

  it("até D90 o aviso continua o mesmo", () => {
    render(<AccountBanner status="canceled" userRole="owner" allowedActions={FULL} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Conta cancelada. Você ainda pode consultar e exportar os dados por 90 dias.",
    );
  });

  it.each([
    { role: "owner", accountStatus: "canceled", allowedActions: LIMITED, limited: true },
    { role: "owner", accountStatus: "canceled", allowedActions: FULL, limited: false },
    { role: "owner", accountStatus: "read_only", allowedActions: LIMITED, limited: false },
    { role: "owner", accountStatus: "active", allowedActions: LIMITED, limited: false },
    { role: "manager", accountStatus: "canceled", allowedActions: LIMITED, limited: false },
  ] as const)(
    "acesso limitado: $role, $accountStatus, com ver lançamentos? $limited",
    ({ limited, ...context }) => {
      expect(isLimitedAccess(context)).toBe(limited);
    },
  );
});
