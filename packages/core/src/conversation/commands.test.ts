import { describe, expect, it } from "vitest";
import { parseCommand, parseSummaryShortcut } from "./commands";

describe("comando desfazer", () => {
  it.each(["desfazer", "Desfazer", "DESFAZER", "  desfazer  ", "desfazer!", "Desfazer."])(
    "reconhece %j",
    (text) => {
      expect(parseCommand(text)).toBe("undo");
    },
  );

  it("ignora espaços e quebras de linha nas pontas", () => {
    expect(parseCommand("\n desfazer \t")).toBe("undo");
  });
});

describe("comando ajuda", () => {
  it.each(["ajuda", "Ajuda", "AJUDA", " ajuda ", "ajuda?", "Ajuda!", "ajúda", "AJÚDA"])(
    "reconhece %j",
    (text) => {
      expect(parseCommand(text)).toBe("help");
    },
  );
});

describe("comandos cancelar e suporte (RF19)", () => {
  it.each(["cancelar", "Cancelar!", " CANCELAR "])("reconhece %j como cancelar", (text) => {
    expect(parseCommand(text)).toBe("cancel");
  });

  it.each(["suporte", "Suporte?", "SUPORTE"])("reconhece %j como suporte", (text) => {
    expect(parseCommand(text)).toBe("support");
  });

  it("não confunde frase com comando", () => {
    expect(parseCommand("cancelar o pedido do camarão")).toBeNull();
    expect(parseCommand("preciso de suporte")).toBeNull();
  });
});

describe("comandos trocar unidade e trocar empresa (RF19)", () => {
  it.each(["trocar unidade", " Trocar Unidade! ", "TROCAR  UNIDADE."])(
    "reconhece %j como trocar unidade",
    (text) => {
      expect(parseCommand(text)).toBe("switch_unit");
    },
  );

  it.each(["trocar empresa", "TROCAR EMPRESA.", "trocár  empresa?"])(
    "reconhece %j como trocar empresa",
    (text) => {
      expect(parseCommand(text)).toBe("switch_tenant");
    },
  );

  it("não confunde frase com comando", () => {
    expect(parseCommand("trocar unidade do almoço")).toBeNull();
    expect(parseCommand("quero trocar empresa")).toBeNull();
  });
});

describe("o que não é comando", () => {
  it.each([
    "",
    "   ",
    "desfazer o almoço",
    "me ajuda a lançar",
    "paguei 100 de carne",
    "ajuda desfazer",
    "desfazerr",
  ])("não trata %j como comando", (text) => {
    expect(parseCommand(text)).toBeNull();
  });
});

describe("atalho de resumo", () => {
  it.each([
    ["resumo de hoje", "today"],
    ["Resumo hoje!", "today"],
    ["resumo do dia", "today"],
    ["resumo da semana", "this_week"],
    ["resumo semana", "this_week"],
    ["resumo do mês", "this_month"],
    ["resumo mes", "this_month"],
  ])("reconhece %j", (text, period) => {
    expect(parseSummaryShortcut(text)).toEqual({ period, all: false });
    expect(parseSummaryShortcut(`${text} geral`)).toEqual({ period, all: true });
  });

  it.each(["resumo", "resumo de ontem", "me manda o resumo de hoje"])("recusa %j", (text) => {
    expect(parseSummaryShortcut(text)).toBeNull();
  });
});
