import { createHmac } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { setCookies } from "./auth-harness";

/** Cookies que o navegador guardaria depois da resposta, por cima dos que já tinha. */
export function cookieJar(response: LightMyRequestResponse, previous = ""): string {
  const kept = new Map<string, string>();
  const put = (pair: string) => {
    const at = pair.indexOf("=");
    kept.set(pair.slice(0, at), pair.slice(at + 1));
  };
  for (const pair of previous.split("; ").filter(Boolean)) put(pair);
  for (const cookie of setCookies(response)) {
    const [pair = ""] = cookie.split(";");
    if (/max-age=0(;|$)/i.test(cookie)) kept.delete(pair.slice(0, pair.indexOf("=")));
    else put(pair);
  }
  return [...kept].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** TOTP (RFC 6238) do segredo que vem na URI, no passo atual. */
export function totp(uri: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const secret = new URL(uri).searchParams.get("secret") ?? "";
  const bits = [...secret.replace(/=+$/, "")]
    .map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac("sha1", key).update(step).digest();
  const at = (digest[digest.length - 1] as number) & 0x0f;
  return String((digest.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
