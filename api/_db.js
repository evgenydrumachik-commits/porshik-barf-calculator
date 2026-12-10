let queryOverride = null;
let transactionOverride = null;
let sqlClientPromise = null;
let poolPromise = null;
const testLockChains = new Map();

const LOCK_KEYS = Object.freeze({
  diary: 731001,
  expenses: 731002
});

function databaseUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || "";
}

function hasDatabase() {
  return Boolean(databaseUrl());
}

function storageUnavailableError() {
  const error = new Error("Neon Postgres ещё не подключён");
  error.statusCode = 503;
  return error;
}

async function getSqlClient() {
  if (!hasDatabase()) throw storageUnavailableError();
  if (!sqlClientPromise) {
    sqlClientPromise = import("@neondatabase/serverless")
      .then(({ neon }) => neon(databaseUrl()));
  }
  return sqlClientPromise;
}

async function getPool() {
  if (!hasDatabase()) throw storageUnavailableError();
  if (!poolPromise) {
    poolPromise = import("@neondatabase/serverless")
      .then(({ Pool }) => new Pool({ connectionString: databaseUrl() }));
  }
  return poolPromise;
}

async function query(text, params = []) {
  if (queryOverride) return queryOverride(text, params);
  const sql = await getSqlClient();
  return sql.query(text, params);
}

async function runWithTestLock(lockKey, task) {
  const key = lockKey == null ? "default" : String(lockKey);
  const previous = testLockChains.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  testLockChains.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (testLockChains.get(key) === tail) {
      testLockChains.delete(key);
    }
  }
}

async function withTransaction(callback, { lockKey = null } = {}) {
  if (!hasDatabase()) throw storageUnavailableError();
  if (transactionOverride) {
    return transactionOverride(callback, { lockKey });
  }
  if (queryOverride) {
    return runWithTestLock(lockKey, async () => {
      await queryOverride("BEGIN", []);
      try {
        if (lockKey !== null && lockKey !== undefined) {
          await queryOverride("SELECT pg_advisory_xact_lock($1)", [lockKey]);
        }
        const result = await callback((text, params = []) => queryOverride(text, params));
        await queryOverride("COMMIT", []);
        return result;
      } catch (error) {
        try {
          await queryOverride("ROLLBACK", []);
        } catch {
          // Ignore rollback failure in test doubles
        }
        throw error;
      }
    });
  }

  const pool = await getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (lockKey !== null && lockKey !== undefined) {
      await client.query("SELECT pg_advisory_xact_lock($1)", [lockKey]);
    }
    const txQuery = async (text, params = []) => {
      const result = await client.query(text, params);
      return result.rows;
    };
    const outcome = await callback(txQuery);
    await client.query("COMMIT");
    return outcome;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve original error
    }
    throw error;
  } finally {
    client.release();
  }
}

function setQueryImplementationForTests(implementation) {
  queryOverride = implementation;
}

function setTransactionImplementationForTests(implementation) {
  transactionOverride = implementation;
}

function resetDatabaseForTests() {
  queryOverride = null;
  transactionOverride = null;
  sqlClientPromise = null;
  poolPromise = null;
  testLockChains.clear();
}

module.exports = {
  LOCK_KEYS,
  databaseUrl,
  hasDatabase,
  query,
  resetDatabaseForTests,
  setQueryImplementationForTests,
  setTransactionImplementationForTests,
  storageUnavailableError,
  withTransaction
};
