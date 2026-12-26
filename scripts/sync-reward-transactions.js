import "dotenv/config";
import oracledb from "oracledb";
import pg from "pg";
import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getWhimtrxPool, closeOraclePools } from "../db/oracle-client.js";

const { Pool } = pg;
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHECKPOINT_PATH = resolve(PROJECT_ROOT, ".state/reward-transactions-checkpoint.json");
const CA_PATH = resolve(PROJECT_ROOT, "certs/prod-ca-2021.crt");
const POLL_INTERVAL_MS = Number(process.env.REWARD_SYNC_INTERVAL_MS || 60_000);
const BATCH_SIZE = Number(process.env.REWARD_SYNC_BATCH_SIZE || 500);
const LOCK_KEY_1 = 741203;
const LOCK_KEY_2 = 1;
const RUN_ONCE = process.argv.includes("--once");

const SELECT_FIRST_BATCH_SQL = `
  SELECT id, customer_id, amount, type, reason, reference, posted_by,
         TO_CHAR(posted_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM') AS posted_at,
         related_transaction_id,
         TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM') AS created_at
  FROM reward_transactions
  ORDER BY created_at ASC, id ASC
  FETCH NEXT ${BATCH_SIZE} ROWS ONLY
`;

const SELECT_AFTER_CHECKPOINT_SQL = `
  SELECT id, customer_id, amount, type, reason, reference, posted_by,
         TO_CHAR(posted_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM') AS posted_at,
         related_transaction_id,
         TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM') AS created_at
  FROM reward_transactions
  WHERE created_at > TO_TIMESTAMP_TZ(:lastCreatedAt, 'YYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM')
     OR (created_at = TO_TIMESTAMP_TZ(:lastCreatedAt, 'YYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM') AND id > :lastId)
  ORDER BY created_at ASC, id ASC
  FETCH NEXT ${BATCH_SIZE} ROWS ONLY
`;

const INSERT_SQL = `
  INSERT INTO public.reward_transactions (
    id, customer_id, amount, type, reason, reference, posted_by,
    posted_at, related_transaction_id, created_at
  ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
  ON CONFLICT (id) DO NOTHING
`;

let stopRequested = false;
let postgresPool;
let lockClient;

function log(message) {
  console.log(`[reward-sync] ${new Date().toISOString()} ${message}`);
}

async function readCheckpoint() {
  try {
    const value = JSON.parse(await readFile(CHECKPOINT_PATH, "utf8"));
    if (typeof value.createdAt !== "string" || typeof value.id !== "string") {
      throw new Error("Checkpoint must contain string createdAt and id fields.");
    }
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function saveCheckpoint(row) {
  await mkdir(dirname(CHECKPOINT_PATH), { recursive: true });
  const tempPath = `${CHECKPOINT_PATH}.tmp`;
  const payload = `${JSON.stringify({ createdAt: row.CREATED_AT, id: row.ID }, null, 2)}\n`;
  await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, CHECKPOINT_PATH);
}

async function acquireWorkerLock() {
  lockClient = await postgresPool.connect();
  const result = await lockClient.query(
    "SELECT pg_try_advisory_lock($1, $2) AS locked",
    [LOCK_KEY_1, LOCK_KEY_2]
  );
  if (!result.rows[0]?.locked) {
    throw new Error("Another reward-transactions sync worker already holds the PostgreSQL advisory lock.");
  }
  lockClient.on("error", (error) => {
    console.error("[reward-sync] Lock connection failed; exiting to avoid running without the lock:", error);
    process.exit(1);
  });
  log("Exclusive worker lock acquired.");
}

async function fetchBatch(oracleConnection, checkpoint) {
  const sql = checkpoint ? SELECT_AFTER_CHECKPOINT_SQL : SELECT_FIRST_BATCH_SQL;
  const binds = checkpoint
    ? { lastCreatedAt: checkpoint.createdAt, lastId: checkpoint.id }
    : {};
  const result = await oracleConnection.execute(sql, binds, {
    outFormat: oracledb.OUT_FORMAT_OBJECT,
    fetchArraySize: BATCH_SIZE,
  });
  return result.rows ?? [];
}

async function writeBatch(rows) {
  const client = await postgresPool.connect();
  try {
    await client.query("BEGIN");
    let inserted = 0;
    let duplicates = 0;
    for (const row of rows) {
      const result = await client.query(INSERT_SQL, [
        row.ID, row.CUSTOMER_ID, row.AMOUNT, row.TYPE, row.REASON,
        row.REFERENCE, row.POSTED_BY, row.POSTED_AT,
        row.RELATED_TRANSACTION_ID, row.CREATED_AT,
      ]);
      if (result.rowCount === 1) inserted += 1;
      else duplicates += 1;
    }
    await client.query("COMMIT");
    return { inserted, duplicates };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function syncAvailableRows() {
  let checkpoint = await readCheckpoint();
  let insertedTotal = 0;
  let duplicateTotal = 0;
  let batchNumber = 0;
  const oraclePool = await getWhimtrxPool();
  const oracleConnection = await oraclePool.getConnection();

  try {
    while (!stopRequested) {
      const rows = await fetchBatch(oracleConnection, checkpoint);
      if (rows.length === 0) break;

      const counts = await writeBatch(rows);
      const lastRow = rows[rows.length - 1];
      // Save progress only after the Supabase transaction commits.
      await saveCheckpoint(lastRow);
      checkpoint = { createdAt: lastRow.CREATED_AT, id: lastRow.ID };

      insertedTotal += counts.inserted;
      duplicateTotal += counts.duplicates;
      batchNumber += 1;
      log(`Batch ${batchNumber}: read ${rows.length}, inserted ${counts.inserted}, already present ${counts.duplicates}.`);
      if (rows.length < BATCH_SIZE) break;
    }
  } finally {
    await oracleConnection.close();
  }

  if (batchNumber) {
    log(`Cycle complete: inserted ${insertedTotal}; already present ${duplicateTotal}.`);
  } else {
    log("No new transactions.");
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitForNextPoll() {
  const deadline = Date.now() + POLL_INTERVAL_MS;
  while (!stopRequested && Date.now() < deadline) {
    await sleep(Math.min(1_000, deadline - Date.now()));
  }
}

function requestShutdown(signal) {
  if (stopRequested) return;
  stopRequested = true;
  log(`${signal} received; stopping after the current operation.`);
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is missing from the environment.");
  if (!Number.isInteger(BATCH_SIZE) || BATCH_SIZE < 1 || BATCH_SIZE > 5000) {
    throw new Error("REWARD_SYNC_BATCH_SIZE must be an integer between 1 and 5000.");
  }
  if (!Number.isInteger(POLL_INTERVAL_MS) || POLL_INTERVAL_MS < 5000) {
    throw new Error("REWARD_SYNC_INTERVAL_MS must be an integer of at least 5000 milliseconds.");
  }

  const databaseUrl = new URL(process.env.DATABASE_URL);
  databaseUrl.searchParams.delete("sslmode");
  databaseUrl.searchParams.delete("sslrootcert");
  const supabaseCA = await readFile(CA_PATH, "utf8");

  postgresPool = new Pool({
    connectionString: databaseUrl.toString(),
    max: 3,
    ssl: { ca: supabaseCA, rejectUnauthorized: true },
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 30_000,
  });
  postgresPool.on("error", (error) => log(`Idle PostgreSQL client error: ${error.message}`));

  await acquireWorkerLock();
  log(`Worker started. Poll interval: ${POLL_INTERVAL_MS / 1000}s; batch size: ${BATCH_SIZE}.`);

  do {
    try {
      await syncAvailableRows();
    } catch (error) {
      console.error(`[reward-sync] ${new Date().toISOString()} Sync cycle failed:`, error);
    }
    if (RUN_ONCE || stopRequested) break;
    await waitForNextPoll();
  } while (!stopRequested);
}

process.on("SIGTERM", () => requestShutdown("SIGTERM"));
process.on("SIGINT", () => requestShutdown("SIGINT"));

main()
  .catch((error) => {
    console.error("[reward-sync] Fatal startup error:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (lockClient) {
      await lockClient.query("SELECT pg_advisory_unlock($1, $2)", [LOCK_KEY_1, LOCK_KEY_2]).catch(() => {});
      lockClient.release();
    }
    if (postgresPool) await postgresPool.end().catch(() => {});
    await closeOraclePools().catch(() => {});
  });
