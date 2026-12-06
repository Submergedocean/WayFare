const { AsyncLocalStorage } = require('async_hooks');
const store = require('./json-store');

// ---------------------------------------------------------------------
// The data layer the whole app uses: `await db.users.findById(id)`, `await db.bookings.create({...})`, ...
//
// Every method returns a promise, whichever backend is behind it. Today that backend is the JSON-file store
// (./json-store.js); PostgreSQL is added next to it in the cloud phase (AWS-01). Because a database answers
// later, callers must `await` every call: a forgotten `await` hands back a promise, which always looks "found".
//
// TRANSACTIONS
// A request that checks something and then writes (is the car free? -> save the booking) must not be interrupted
// between the check and the write. Wrap such steps in `db.withTransaction(async () => { ... })`:
//   - nothing else touches the data until the function finishes;
//   - calls inside it (also in functions it calls) belong to the transaction automatically;
//   - transactions can be nested; the inner one joins the outer one;
//   - on the JSON store, collections written during the transaction are snapshotted in memory and restored on disk
//     if the function throws (an abrupt OS/process crash mid-write still awaits PostgreSQL in AWS-01).
// Keep slow work that is not data access (password hashing, sending email, file uploads) outside transactions:
// everyone else waits meanwhile.
// ---------------------------------------------------------------------

const transaction = new AsyncLocalStorage(); // set while code runs inside withTransaction
let queue = Promise.resolve();               // data access runs one piece at a time, in arrival order

const ignore = () => {};

function exclusive(task) {
  const result = queue.then(task);
  queue = result.then(ignore, ignore); // a failed task must not block the ones behind it
  return result;
}

function insideTransaction() {
  const context = transaction.getStore();
  return Boolean(context && context.active);
}

// Turns one synchronous store method into a promise-returning one that respects transactions
function asyncMethod(owner, method) {
  return (...args) => {
    if (insideTransaction()) {
      return new Promise(resolve => resolve(method.apply(owner, args)));
    }
    return exclusive(() => method.apply(owner, args));
  };
}

const db = {
  // Runs fn immediately if outside a transaction, or right after the outermost transaction commits
  onCommit(fn) {
    const context = transaction.getStore();
    if (context && context.active) {
      context.afterCommit.push(fn);
    } else {
      fn();
    }
  },

  async withTransaction(work) {
    if (insideTransaction()) return work();
    const afterCommit = [];
    const out = await exclusive(() => {
      const context = { active: true, afterCommit };
      return transaction.run(context, async () => {
        if (typeof store._beginTransaction === 'function') store._beginTransaction();
        try {
          const res = await work();
          if (typeof store._commitTransaction === 'function') store._commitTransaction();
          return res;
        } catch (err) {
          if (typeof store._rollbackTransaction === 'function') store._rollbackTransaction();
          throw err;
        } finally {
          // Work started inside the transaction but still running after it (a forgotten await) is on its own
          context.active = false;
        }
      });
    });
    // Run post-commit hooks AFTER releasing the exclusive queue lock so db.* calls inside hooks never deadlock
    for (const fn of afterCommit) {
      await fn();
    }
    return out;
  }
};

for (const [name, value] of Object.entries(store)) {
  if (name.startsWith('_')) continue;
  if (typeof value === 'function') {
    db[name] = asyncMethod(store, value);
  } else {
    db[name] = {};
    for (const [methodName, method] of Object.entries(value)) {
      db[name][methodName] = asyncMethod(value, method);
    }
  }
}

module.exports = db;
