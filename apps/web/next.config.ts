import type { NextConfig } from "next";
import { parsePublicEnv, parseWebEnv } from "./lib/env";
import { securityHeadersConfig } from "./lib/security-headers";

// Número de WhatsApp inválido derruba o build (falha cedo); ausente é aceito e a tela avisa.
parsePublicEnv(process.env);

const nextConfig: NextConfig = {
  transpilePackages: ["@app/config", "@app/core"],
  // Dois flags explícitos (a doc manda definir partialPrefetching para não gerar aviso).
  cacheComponents: true,
  partialPrefetching: true,
  // O proxy do Next (rewrite de /api/*) corta em silêncio o corpo acima de 10 MiB; o arquivo de
  // importação pode ter até DOCUMENT_MAX_BYTES (10 MiB). Com 12 MB o corte nunca acontece antes da
  // API, que é quem recusa o que passa do limite (413 `file_too_large`).
  experimental: { proxyClientMaxBodySize: "12mb" },
  async headers() {
    return securityHeadersConfig();
  },
  // Cookies de primeira parte: o navegador fala só com o web, que repassa /api/* para a API.
  async rewrites() {
    // Em desenvolvimento a API local é o padrão (o Next não lê o .env da raiz do monorepo).
    // Em produção a variável é obrigatória e a falta dela derruba o build, de propósito.
    const fallback =
      process.env.NODE_ENV === "production" ? {} : { API_URL: "http://localhost:4000" };
    const { API_URL } = parseWebEnv({ ...fallback, ...process.env });
    return [{ source: "/api/:path*", destination: `${API_URL}/api/:path*` }];
  },
};

export default nextConfig;
