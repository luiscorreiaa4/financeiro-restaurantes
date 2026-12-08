// O core compila sem os tipos do DOM nem do Node; `TextDecoder` é global nos dois.
declare const TextDecoder: new (
  label: string,
  options?: { fatal?: boolean },
) => { decode(input: Uint8Array): string };

/**
 * Texto de um arquivo CSV (RF35). O TextDecoder já tira o BOM; o que não é UTF-8 válido é tratado
 * como Windows-1252, o que o Excel em português grava ao "Salvar como CSV".
 */
export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}
