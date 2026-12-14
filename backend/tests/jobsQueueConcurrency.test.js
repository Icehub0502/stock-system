// Adding cars to the queue at the same moment (two counters, two branches) must never deadlock.
// Production 2026-12-14: ER_LOCK_DEADLOCK on POST /api/jobs at
//   SELECT queue_no FROM jobs WHERE shop_id = ? AND job_date = ? AND queue_no REGEXP '^[0-9]+$' FOR UPDATE
// see utils/jobDayLock.js and db/jobDayLockSchema.js for the cause and the fix.
const request = require('supertest');

// the real lock, wrapped so one test can make it fail once with a deadlock
jest.mock('../src/utils/jobDayLock', () => {
  const real = jest.requireActual('../src/utils/jobDayLock');
  return { ...real, lockJobDay: jest.fn(real.lockJobDay) };
});

const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { generateJobNo } = require('../src/utils/generateJobNo');
const { lockJobDay } = require('../src/utils/jobDayLock');
const { getOfficeToken, createShop, dropShop, createCustomerWithVehicle, cleanupCustomer } = require('./helpers');

const app = createApp();

// far-future days of their own, emptied before and after: numbering starts from 1 on each
const DAY_TWO_BRANCHES = '2098-05-01';
const DAY_FIRST_CAR = '2098-05-02';
const DAY_HTTP = '2098-05-03';
const DAY_RETRY = '2098-05-04';
const DAYS = [DAY_TWO_BRANCHES, DAY_FIRST_CAR, DAY_HTTP, DAY_RETRY];

// the statement of POST /api/jobs that deadlocked (jobs.routes.js), with the index it is forced onto
const queueSql = (index) => `SELECT queue_no FROM jobs FORCE INDEX (${index})
  WHERE shop_id = ? AND job_date = ? AND queue_no REGEXP '^[0-9]+$' FOR UPDATE`;
const OLD_INDEX = 'idx_jobs_date_queue'; // what the optimizer picked on production (EXPLAIN, 2026-12-14): no shop_id
const NEW_INDEX = 'idx_jobs_shop_date_queue';

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const settle = (promise) => promise.then(() => 'ok', (err) => err.code || err.message);

let office;
let shopB;
let fixtureA;
let fixtureB;

async function emptyDays() {
  await pool.query('DELETE FROM jobs WHERE job_date IN (?)', [DAYS]);
  await pool.query('DELETE FROM job_day_locks WHERE job_date IN (?)', [DAYS]);
}

async function seedJob(shopId, day, queueNo) {
  const prefix = `JB-${day.slice(2, 4)}${day.slice(5, 7)}${day.slice(8, 10)}-`;
  await pool.query(
    "INSERT INTO jobs (shop_id, job_no, queue_no, job_date, status) VALUES (?, ?, ?, ?, 'received')",
    [shopId, `${prefix}${String(queueNo).padStart(3, '0')}`, String(queueNo), day]
  );
}

async function twoConnections() {
  const a = await pool.getConnection();
  const b = await pool.getConnection();
  // a wrong expectation fails in seconds instead of hanging on the 50 s default lock wait
  await a.query('SET SESSION innodb_lock_wait_timeout = 5');
  await b.query('SET SESSION innodb_lock_wait_timeout = 5');
  return [a, b];
}

async function releaseBoth(a, b) {
  await a.rollback().catch(() => {});
  await b.rollback().catch(() => {});
  await a.query('SET SESSION innodb_lock_wait_timeout = DEFAULT').catch(() => {});
  await b.query('SET SESSION innodb_lock_wait_timeout = DEFAULT').catch(() => {});
  a.release();
  b.release();
}

// two transactions on their own connections; always rolled back and released
async function withTwoTransactions(fn) {
  const [a, b] = await twoConnections();
  try {
    await a.beginTransaction();
    await b.beginTransaction();
    return await fn(a, b);
  } finally {
    await releaseBoth(a, b);
  }
}

beforeAll(async () => {
  office = await getOfficeToken();
  shopB = await createShop();
  fixtureA = await createCustomerWithVehicle({ namePrefix: 'Queue Concurrency' });
  const [customerB] = await pool.query(
    "INSERT INTO customers (shop_id, customer_code, customer_name, phone, found_via) VALUES (?, 'QC-B', 'Queue Concurrency B', '0800000000', 'returning')",
    [shopB.shopId]
  );
  const [vehicleB] = await pool.query(
    "INSERT INTO vehicles (shop_id, customer_id, brand, model, color, license_plate, mileage) VALUES (?, ?, 'TestBrand', 'TestModel', 'Black', 'QC-B-1', 0)",
    [shopB.shopId, customerB.insertId]
  );
  fixtureB = { customerId: customerB.insertId, vehicleId: vehicleB.insertId };
  await emptyDays();
});

afterAll(async () => {
  await emptyDays();
  await pool.query('DELETE FROM jobs WHERE shop_id = ?', [shopB.shopId]);
  await pool.query('DELETE FROM vehicles WHERE id = ?', [fixtureB.vehicleId]);
  await pool.query('DELETE FROM customers WHERE id = ?', [fixtureB.customerId]);
  await cleanupCustomer(fixtureA.customerId);
  await dropShop(shopB.shopId);
});

describe('root cause: two branches adding a car at the same moment', () => {
  // Each transaction first numbers the job (generateJobNo locks its own shop's rows of the day), then reads the
  // queue numbers. On an index without shop_id that read walks the other branch's rows too, which the other
  // transaction already holds: A holds an index entry and waits for B's row, B waits for that same entry.
  async function twoBranchesAtOnce(index) {
    return withTwoTransactions(async (a, b) => {
      await generateJobNo(a, DAY_TWO_BRANCHES, 1);
      await generateJobNo(b, DAY_TWO_BRANCHES, shopB.shopId);
      const first = settle(a.query(queueSql(index), [1, DAY_TWO_BRANCHES]));
      await pause(300); // A is now waiting inside the scan
      const second = settle(b.query(queueSql(index), [shopB.shopId, DAY_TWO_BRANCHES]));
      return Promise.all([first, second]);
    });
  }

  beforeAll(async () => {
    for (const shopId of [1, shopB.shopId]) {
      await seedJob(shopId, DAY_TWO_BRANCHES, 1);
      await seedJob(shopId, DAY_TWO_BRANCHES, 2);
    }
  });

  test('on the old index (job_date, queue_no) one of them gets ER_LOCK_DEADLOCK — the production error', async () => {
    expect(await twoBranchesAtOnce(OLD_INDEX)).toContain('ER_LOCK_DEADLOCK');
  });

  test('on the per-shop index both go through', async () => {
    expect(await twoBranchesAtOnce(NEW_INDEX)).toEqual(['ok', 'ok']);
  });

  test('the queue lookup now uses the per-shop index', async () => {
    const [[plan]] = await pool.query(
      "EXPLAIN SELECT queue_no FROM jobs WHERE shop_id = 1 AND job_date = ? AND queue_no REGEXP '^[0-9]+$' FOR UPDATE",
      [DAY_TWO_BRANCHES]
    );
    expect(plan.key).toBe(NEW_INDEX);
  });
});

describe('root cause: two counters of one shop adding the first car of the day', () => {
  // The newest shop's latest day sits at the very end of both indexes. Nothing numbered on that day yet: both
  // FOR UPDATE reads find no row and only lock the empty gap up to the end of the index. Gap locks do not block
  // each other, so both read "next = 1", then each INSERT waits for the other's gap lock.
  // (Inside the index, the read would lock the next row instead and the second counter would just wait.)
  async function numberAndInsert(conn, day) {
    const jobNo = await generateJobNo(conn, day, shopB.shopId);
    const [rows] = await conn.query(queueSql(NEW_INDEX), [shopB.shopId, day]);
    const queueNo = String(rows.reduce((max, r) => Math.max(max, Number(r.queue_no)), 0) + 1);
    await conn.query(
      "INSERT INTO jobs (shop_id, job_no, queue_no, job_date, status) VALUES (?, ?, ?, ?, 'received')",
      [shopB.shopId, jobNo, queueNo, day]
    );
    return { jobNo, queueNo };
  }

  test('without the day lock both read the empty day and their inserts deadlock', async () => {
    const results = await withTwoTransactions(async (a, b) => {
      await generateJobNo(a, DAY_FIRST_CAR, shopB.shopId);
      await generateJobNo(b, DAY_FIRST_CAR, shopB.shopId);
      await a.query(queueSql(NEW_INDEX), [shopB.shopId, DAY_FIRST_CAR]);
      await b.query(queueSql(NEW_INDEX), [shopB.shopId, DAY_FIRST_CAR]);
      const insert = "INSERT INTO jobs (shop_id, job_no, queue_no, job_date, status) VALUES (?, 'JB-980502-001', '1', ?, 'received')";
      const first = settle(a.query(insert, [shopB.shopId, DAY_FIRST_CAR]));
      await pause(300);
      const second = settle(b.query(insert, [shopB.shopId, DAY_FIRST_CAR]));
      return Promise.all([first, second]);
    });
    expect(results).toContain('ER_LOCK_DEADLOCK');
  });

  test('with lockJobDay first the second counter waits, then gets the next numbers', async () => {
    const [a, b] = await twoConnections();
    try {
      await a.beginTransaction();
      await b.beginTransaction();
      await lockJobDay(a, shopB.shopId, DAY_FIRST_CAR);
      let bLocked = false;
      const bTurn = lockJobDay(b, shopB.shopId, DAY_FIRST_CAR).then(() => { bLocked = true; });
      await pause(300);
      expect(bLocked).toBe(false); // waits on the day row, holding nothing else
      const first = await numberAndInsert(a, DAY_FIRST_CAR);
      await a.commit();
      await bTurn;
      const second = await numberAndInsert(b, DAY_FIRST_CAR);
      await b.commit();
      expect(first).toEqual({ jobNo: 'JB-980502-001', queueNo: '1' });
      expect(second).toEqual({ jobNo: 'JB-980502-002', queueNo: '2' });
    } finally {
      await releaseBoth(a, b);
    }
  });
});

describe('POST /api/jobs under load', () => {
  const add = (token, vehicleId, day, extra = {}) => request(app)
    .post('/api/jobs')
    .set('Authorization', `Bearer ${token}`)
    .send({ vehicle_id: vehicleId, job_date: day, symptom: 'concurrency test', ...extra });

  test('5 cars in each of two branches at once, on an empty day: all saved, numbers 1–5 in each branch', async () => {
    const calls = [];
    for (let i = 0; i < 5; i += 1) {
      calls.push(add(office, fixtureA.vehicleId, DAY_HTTP));
      calls.push(add(shopB.token, fixtureB.vehicleId, DAY_HTTP));
    }
    const responses = await Promise.all(calls);
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(201));

    const [rows] = await pool.query(
      'SELECT shop_id, job_no, queue_no FROM jobs WHERE job_date = ? ORDER BY shop_id, CAST(queue_no AS UNSIGNED)',
      [DAY_HTTP]
    );
    for (const shopId of [1, shopB.shopId]) {
      const mine = rows.filter((r) => r.shop_id === shopId);
      expect(mine.map((r) => r.queue_no)).toEqual(['1', '2', '3', '4', '5']);
      expect(new Set(mine.map((r) => r.job_no)).size).toBe(5);
    }
  });

  test('two counters asking for the same queue number at once: one keeps it, the other gets the next free one', async () => {
    const [first, second] = await Promise.all([
      add(office, fixtureA.vehicleId, DAY_HTTP, { queue_no: '9' }),
      add(office, fixtureA.vehicleId, DAY_HTTP, { queue_no: '9' }),
    ]);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect([first.body.queue_no, second.body.queue_no].sort()).toEqual(['10', '9']);
  });

  test('a deadlock is retried: the car is still added, exactly once', async () => {
    const deadlock = Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), {
      code: 'ER_LOCK_DEADLOCK', errno: 1213,
    });
    lockJobDay.mockClear();
    lockJobDay.mockImplementationOnce(async () => { throw deadlock; });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await add(office, fixtureA.vehicleId, DAY_RETRY);
      expect(res.status).toBe(201);
      expect(res.body.queue_no).toBe('1');
      expect(lockJobDay).toHaveBeenCalledTimes(2);
      const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM jobs WHERE job_date = ?', [DAY_RETRY]);
      expect(n).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });
});
