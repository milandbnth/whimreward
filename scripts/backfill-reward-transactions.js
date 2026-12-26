
import "dotenv/config";
import oracledb from "oracledb";
import pg from "pg";
import {
    getWhimtrxPool,
    closeOraclePools,
} from "../db/oracle-client.js";
import { readFileSync } from "node:fs";

const { Pool } = pg;

const EXPECTED_SOURCE_ROWS = 24;
const APPLY = process.argv.includes("--apply");

const ORACLE_SQL = `
  SELECT
    id,
    customer_id,
    amount,
    type,
    reason,
    reference,
    posted_by,
    TO_CHAR(
      posted_at,
      'YYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM'
    ) AS posted_at,
    related_transaction_id,
    TO_CHAR(
      created_at,
      'YYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM'
    ) AS created_at
  FROM reward_transactions
  ORDER BY created_at ASC, id ASC
`;

const INSERT_SQL = `
  INSERT INTO public.reward_transactions (
    id,
    customer_id,
    amount,
    type,
    reason,
    reference,
    posted_by,
    posted_at,
    related_transaction_id,
    created_at
  )
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
  ON CONFLICT (id) DO NOTHING
`;

async function main() {
    if (!process.env.DATABASE_URL) {
        throw new Error("DATABASE_URL is missing from .env");
    }

    const oraclePool = await getWhimtrxPool();


    const databaseUrl = new URL(process.env.DATABASE_URL);

    databaseUrl.searchParams.delete("sslmode");
    databaseUrl.searchParams.delete("sslrootcert");

    const supabaseCA = readFileSync(
        new URL("../certs/prod-ca-2021.crt", import.meta.url),
        "utf8"
    );

    const postgresPool = new Pool({
        connectionString: databaseUrl.toString(),
        max: 2,
        ssl: {
            ca: supabaseCA,
            rejectUnauthorized: true,
        },
    });


    let oracleConnection;
    let client;

    try {
        oracleConnection = await oraclePool.getConnection();

        const result = await oracleConnection.execute(
            ORACLE_SQL,
            [],
            { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );

        const rows = result.rows;

        console.log(`Oracle transactions found: ${rows.length}`);

        if (rows.length !== EXPECTED_SOURCE_ROWS) {
            throw new Error(
                `Expected ${EXPECTED_SOURCE_ROWS} rows, found ${rows.length}. ` +
                "Review the source before importing."
            );
        }

        const ids = rows.map(row => row.ID);

        if (new Set(ids).size !== rows.length) {
            throw new Error("Duplicate transaction IDs found in Oracle.");
        }

        client = await postgresPool.connect();

        const existingResult = await client.query(
            `SELECT id
       FROM public.reward_transactions
       WHERE id = ANY($1::varchar[])`,
            [ids]
        );

        const existingIds = new Set(
            existingResult.rows.map(row => row.id)
        );

        const pending = rows.filter(row => !existingIds.has(row.ID));

        console.log(`Already present: ${existingIds.size}`);
        console.log(`Ready to insert: ${pending.length}`);

        if (!APPLY) {
            console.log("\nDRY RUN: No records were inserted.");
            console.log("Run with --apply to perform the import.");
            return;
        }

        await client.query("BEGIN");

        let inserted = 0;
        let skipped = 0;

        for (const row of rows) {
            const values = [
                row.ID,
                row.CUSTOMER_ID,
                row.AMOUNT,
                row.TYPE,
                row.REASON,
                row.REFERENCE,
                row.POSTED_BY,
                row.POSTED_AT,
                row.RELATED_TRANSACTION_ID,
                row.CREATED_AT,
            ];

            const response = await client.query(INSERT_SQL, values);

            if (response.rowCount === 1) {
                inserted++;
            } else {
                skipped++;
            }
        }

        await client.query("COMMIT");

        const verification = await client.query(
            `SELECT COUNT(*)::int AS imported_count
       FROM public.reward_transactions
       WHERE id = ANY($1::varchar[])`,
            [ids]
        );

        console.log("\nBACKFILL COMPLETE");
        console.log(`Inserted: ${inserted}`);
        console.log(`Skipped: ${skipped}`);
        console.log(
            `Verified source IDs in Supabase: ${verification.rows[0].imported_count
            }`
        );

        if (verification.rows[0].imported_count !== rows.length) {
            throw new Error("Verification failed: not all source IDs exist.");
        }
    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(() => { });
        }

        throw error;
    } finally {
        if (oracleConnection) {
            await oracleConnection.close();
        }

        if (client) {
            client.release();
        }

        await postgresPool.end();
        await closeOraclePools();
    }
}

main().catch(error => {
    console.error("\nBACKFILL FAILED:", error.message);
    process.exitCode = 1;
});
