import { describe, expect, it } from "vitest";
import { visibleNavItems } from "./navigation";

const labels = (actions: string[]) => visibleNavItems(actions).map((item) => item.label);

describe("menu por permissão", () => {
  it("Importações aparece com import:data, depois de Exportações, e some sem", () => {
    const withImport = labels(["export:data", "import:data"]);
    expect(withImport).toContain("Importações");
    expect(withImport.indexOf("Importações")).toBe(withImport.indexOf("Exportações") + 1);
    expect(labels(["export:data", "fiscal:send_xml"])).not.toContain("Importações");
  });

  it("aponta para /importacoes", () => {
    const item = visibleNavItems(["import:data"]).find((entry) => entry.label === "Importações");
    expect(item?.href).toBe("/importacoes");
  });
});
