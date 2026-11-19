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
//   - transactions can be nested; the inner one joins the outer one.
// On the JSON store a transaction gives exclusive access but cannot undo writes when the function throws, so
// code must still tidy up after a failure (see BookingEngine.createBooking). Keep slow work that is not data
// access (password hashing, sending email, file uploads) outside transactions: everyone else waits meanwhile.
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
  async withTransaction(work) {
    if (insideTransaction()) return work();
    return exclusive(() => {
      const context = { active: true };
      return transaction.run(context, async () => {
        try {
          return await work();
        } finally {
          // Work started inside the transaction but still running after it (a forgotten await) is on its own
          context.active = false;
        }
      });
    });
  }
};

for (const [name, value] of Object.entries(store)) {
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
