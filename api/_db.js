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

async function closePool() {
  const activePoolPromise = poolPromise;
  if (!activePoolPromise) return;

  try {
    const pool = await activePoolPromise;
    await pool.end();
  } finally {
    if (poolPromise === activePoolPromise) {
      poolPromise = null;
    }
  }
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

function normalizeLockKeys(lockKey, lockKeys) {
  const suppliedKeys = Array.isArray(lockKeys)
    ? lockKeys
    : (lockKeys == null ? [] : [lockKeys]);
  const keys = [...suppliedKeys, ...(lockKey == null ? [] : [lockKey])];
  const uniqueKeys = new Set();
  for (const key of keys) {
    if (key == null) continue;
    const numericKey = Number(key);
    if (!Number.isSafeInteger(numericKey)) {
      throw new TypeError("Transaction advisory lock keys must be safe integers");
    }
    uniqueKeys.add(numericKey);
  }
  return [...uniqueKeys].sort((a, b) => a - b);
}

async function runWithTestLocks(lockKeys, task) {
  if (!lockKeys.length) return runWithTestLock(null, task);
  const acquireNext = (index) => {
    if (index >= lockKeys.length) return task();
    return runWithTestLock(lockKeys[index], () => acquireNext(index + 1));
  };
  return acquireNext(0);
}

async function withTransaction(callback, { lockKey = null, lockKeys = null } = {}) {
  if (!hasDatabase()) throw storageUnavailableError();
  const orderedLockKeys = normalizeLockKeys(lockKey, lockKeys);
  if (transactionOverride) {
    const runTransaction = () => transactionOverride(callback, { lockKey, lockKeys: orderedLockKeys });
    return orderedLockKeys.length ? runWithTestLocks(orderedLockKeys, runTransaction) : runTransaction();
  }
  if (queryOverride) {
    return runWithTestLocks(orderedLockKeys, async () => {
      await queryOverride("BEGIN", []);
      try {
        for (const key of orderedLockKeys) {
          await queryOverride("SELECT pg_advisory_xact_lock($1)", [key]);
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
    for (const key of orderedLockKeys) {
      await client.query("SELECT pg_advisory_xact_lock($1)", [key]);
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

function setPoolImplementationForTests(implementation) {
  poolPromise = implementation == null ? null : Promise.resolve(implementation);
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
  closePool,
  resetDatabaseForTests,
  setPoolImplementationForTests,
  setQueryImplementationForTests,
  setTransactionImplementationForTests,
  storageUnavailableError,
  withTransaction
};
