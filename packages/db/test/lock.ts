import type pg from "pg";

const POLL_MS = 20;
const MAX_POLLS = 500;

/**
 * Deixa uma escrita sem commit numa conexão admin, dispara `run`, espera ele parar na trava (ou
 * terminar sem parar) e só então comita. Torna a corrida entre duas transações determinística.
 */
export async function runWhileHolding<T>(
  admin: pg.Pool,
  hold: (client: pg.PoolClient) => Promise<unknown>,
  run: () => Promise<T>,
): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query("begin");
    await hold(client);
    let settled = false;
    const running = run().finally(() => {
      settled = true;
    });
    // A rejeição é entregue no `await running` abaixo.
    running.catch(() => undefined);
    for (let poll = 0; !settled && poll < MAX_POLLS; poll += 1) {
      const { rows } = await admin.query(
        "select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
      );
      if (rows.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    await client.query("commit");
    return await running;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Conexões paradas numa trava de `pid`. */
export const waitingOn = async (admin: pg.Pool, pid: number) =>
  (
    await admin.query<{ pid: number }>(
      "select pid from pg_stat_activity where wait_event_type = 'Lock' and $1 = any(pg_blocking_pids(pid))",
      [pid],
    )
  ).rows.map((row) => row.pid);

/**
 * Como `runWhileHolding`, mas a barreira é a própria trava: `run` tem de parar por causa desta
 * conexão (`pg_blocking_pids`), senão falha. `meanwhile` acontece com `run` parado, antes do commit.
 */
export async function runBlockedBy<T>(
  admin: pg.Pool,
  hold: (client: pg.PoolClient) => Promise<unknown>,
  run: () => Promise<T>,
  meanwhile: (client: pg.PoolClient) => Promise<unknown>,
): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
    const pid = rows[0]?.pid ?? 0;
    await hold(client);
    let settled = false;
    const running = run().finally(() => {
      settled = true;
    });
    // A rejeição é entregue no `await running` abaixo.
    running.catch(() => undefined);
    let blocked = false;
    for (let poll = 0; !blocked && !settled && poll < MAX_POLLS; poll += 1) {
      blocked = (await waitingOn(admin, pid)).length > 0;
      if (!blocked) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    if (!blocked) throw new Error("a operação não esperou a trava desta conexão");
    await meanwhile(client);
    await client.query("commit");
    return await running;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
