import { z } from "zod";
import { type AuthClient, createAuthClient } from "@/features/auth/auth-client";
import { createApiClient } from "@/lib/api/client";

const enrollmentSchema = z.object({
  totpURI: z.string().startsWith("otpauth://"),
  backupCodes: z.array(z.string()).min(1),
});

export type Enrollment = z.infer<typeof enrollmentSchema>;

export type ActivationClient = Pick<AuthClient, "verifyTotp" | "signOut"> & {
  /** Gera o segredo e os códigos de reserva; a ativação só vale depois do `verifyTotp`. */
  enable(password: string): Promise<Enrollment>;
};

/**
 * Sem o tratamento global do navegador: aqui o 401 também é "código errado" e não pode levar ao
 * login. Sem TanStack Query, para o segredo não ficar em cache nenhum.
 */
export function createActivationClient(fetchImpl?: typeof fetch): ActivationClient {
  const api = createApiClient({ baseUrl: "", fetch: fetchImpl });
  const auth = createAuthClient(fetchImpl);
  return {
    enable: (password) => api.post("/api/auth/two-factor/enable", { password }, enrollmentSchema),
    verifyTotp: (code) => auth.verifyTotp(code),
    signOut: () => auth.signOut(),
  };
}
