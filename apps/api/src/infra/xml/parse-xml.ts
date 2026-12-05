import { err, ok, type Result } from "@app/core";
import { XMLParser, XMLValidator } from "fast-xml-parser";

export type ParseXmlError = { readonly code: "xml_invalid" | "xml_doctype" };

const ARRAY_TAGS = new Set(["det", "dup", "detPag"]);

/**
 * Leitor de XML do arquivo enviado (RF31): tudo vira texto (`parseTagValue: false`, para que
 * "0010.50" nunca vire número, RNF13), namespace removido e `det`, `dup` e `detPag` sempre em lista.
 *
 * Segurança (XXE, bomba de entidades): qualquer `<!DOCTYPE` é recusado por texto ANTES da
 * biblioteca. Sem DOCTYPE só existem as cinco entidades predefinidas, então `processEntities`
 * fica ligado só para decodificar `&amp;` e afins (ruling da E14a: com `false` a biblioteca deixa
 * `&amp;` literal no nome do fornecedor).
 */
export function parseXml(bytes: Uint8Array): Result<unknown, ParseXmlError> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return err({ code: "xml_invalid" });
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (/<!DOCTYPE/i.test(text)) return err({ code: "xml_doctype" });
  if (XMLValidator.validate(text) !== true) return err({ code: "xml_invalid" });

  const parser = new XMLParser({
    processEntities: true,
    htmlEntities: false,
    parseTagValue: false,
    parseAttributeValue: false,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
    isArray: (name) => ARRAY_TAGS.has(name),
  });
  try {
    return ok(parser.parse(text));
  } catch {
    return err({ code: "xml_invalid" });
  }
}
