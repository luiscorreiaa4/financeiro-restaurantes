import { z } from "zod";

// Cota de consultas pelo WhatsApp que o dono vê (RF21.Obs1: "o Dono vê apenas a cota de
// consultas", nunca o custo de IA). Só Zod e tipos.

const count = z.number().int().min(0);

/** `GET /api/usage/queries`: uso do mês de negócio, cota efetiva e o aviso de 80% (RF21.R3). */
export const queryQuotaSchema = z
  .object({
    used: count,
    quota: count,
    ratioPermille: count.max(1000),
    warn: z.boolean(),
  })
  .strict();

export type QueryQuota = z.infer<typeof queryQuotaSchema>;
