import type { BusinessDate } from "../entry/business-date";

/** Último dia que o Excel aceita: 31/12/9999. */
const MAX_SERIAL = 2_958_465;
/** O Excel conta um 29/02/1900 que não existiu. */
const PHANTOM_DAY = 60;

/**
 * Data de um serial do Excel (sistema de 1900). A fração é a hora do dia e é descartada. O dia 60
 * (29/02/1900) não existe e é recusado; antes dele a contagem tem um dia a menos de ajuste.
 */
export function excelSerialToDate(serial: string): BusinessDate | null {
  const match = /^(\d+)(?:\.\d+)?$/.exec(serial.trim());
  if (!match) return null;
  const day = Number(match[1]);
  if (day < 1 || day > MAX_SERIAL || day === PHANTOM_DAY) return null;
  const base = Date.UTC(1899, 11, day < PHANTOM_DAY ? 31 : 30);
  return new Date(base + day * 86_400_000).toISOString().slice(0, 10);
}
