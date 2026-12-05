import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "../src/client";
import { createInboundIngestRepo } from "../src/inbound-ingest-repo";
import { createInboundProcessingRepo } from "../src/inbound-processing-repo";
import { uuidv7 } from "../src/uuid";
import { startTestDatabase, type TestDatabase } from "./database";
import { createTenant } from "./fixtures";

const CHECK_VIOLATION = "23514";
const KEY = "35260112345678000190550010000001231000001230";

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestDatabase();
});

afterAll(async () => {
  await db?.stop();
});

describe("documento no canal e nota por XML (migration 0028, DD-48)", () => {
  it("aceita mensagem do tipo document", async () => {
    const f = await createTenant(db.admin);
    const id = uuidv7();
    await db.admin.query(
      `insert into inbound_messages (id, tenant_id, user_id, wa_message_id, type, raw, status)
       values ($1, $2, $3, $4, 'document', '{}', 'processed')`,
      [id, f.tenantId, f.userId, `wamid.${uuidv7()}`],
    );
    const { rows } = await db.admin.query("select type from inbound_messages where id = $1", [id]);
    expect(rows[0].type).toBe("document");
  });

  async function insertFiscal(f: Awaited<ReturnType<typeof createTenant>>, columns: string) {
    return db.admin.query(
      `insert into fiscal_documents (id, tenant_id, access_key, inbound_message_id, source, created_by${columns.split("|")[0]})
       values ($1, $2, $3, $4, 'nfe_xml', $5${columns.split("|")[1]})`,
      [uuidv7(), f.tenantId, KEY, f.inboundMessageId, f.userId],
    );
  }

  it("nota nfe_xml sem itens falha no CHECK", async () => {
    const f = await createTenant(db.admin);
    await expect(
      insertFiscal(
        f,
        ", issuer_cnpj, issued_on, total_cents, file_key|, '12345678000190', '2026-01-10', 1000, 'k'",
      ),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it("nota nfe_xml completa é gravada e guarda itens e duplicatas", async () => {
    const f = await createTenant(db.admin);
    await insertFiscal(
      f,
      `, issuer_cnpj, issued_on, total_cents, items, installments, file_key|, '12345678000190', '2026-01-10', 1000, '[{"description":"Arroz","valueCents":1000}]'::jsonb, '[]'::jsonb, 'k'`,
    );
    const { rows } = await db.admin.query(
      "select total_cents, items from fiscal_documents where tenant_id = $1 and source = 'nfe_xml'",
      [f.tenantId],
    );
    expect(Number(rows[0].total_cents)).toBe(1000);
    expect(rows[0].items[0].description).toBe("Arroz");
  });

  it("o repositório devolve o nome do arquivo de um documento", async () => {
    const ingest = createInboundIngestRepo(createDatabase(db.ingest));
    const [stored] = await ingest.saveMessages([
      {
        waMessageId: `wamid.${uuidv7()}`,
        waId: "551187654321",
        waUserId: null,
        type: "document",
        text: null,
        raw: {
          message: {
            document: {
              id: "media-1",
              mime_type: "text/xml",
              filename: "nota.xml",
              caption: "compras",
            },
          },
        },
      },
    ]);
    const claimed = await createInboundProcessingRepo(createDatabase(db.ingest)).claim(
      stored?.id ?? "",
    );
    expect(claimed?.media).toEqual({
      id: "media-1",
      mimeType: "text/xml",
      caption: "compras",
      fileName: "nota.xml",
    });
  });
});
