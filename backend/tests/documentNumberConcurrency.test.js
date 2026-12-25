// Quotations and receipts created at the same moment (two counters, two branches, the LINE bot) must never deadlock
// and never share a number. See utils/documentNumberLock.js for the cause and the fix.
const crypto = require('crypto');

process.env.LINE_CHANNEL_SECRET = 'test-secret-for-jest-only';
const request = require('supertest');

// the real lock, wrapped so a test can make it fail once with a deadlock
jest.mock('../src/utils/documentNumberLock', () => {
  const real = jest.requireActual('../src/utils/documentNumberLock');
  return { ...real, lockDocumentNumbers: jest.fn(real.lockDocumentNumbers) };
});

const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { generateQuotationNo, generateReceiptNo, generateCarSequenceNo } = require('../src/routes/quotations.routes');
const { lockDocumentNumbers } = require('../src/utils/documentNumberLock');
const { lockJobDay } = require('../src/utils/jobDayLock');
const { closeQuotationByQueue } = require('../src/routes/lineWebhook.routes');
const { getOfficeToken, createShop, dropShop, createCustomerWithVehicle, cleanupCustomer } = require('./helpers');

const app = createApp();
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const settle = (promise) => promise.then(() => 'ok', (err) => err.code || err.message);

const pad = (n, width = 2) => String(n).padStart(width, '0');
const now = new Date();
const TODAY = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const TODAY_THAI = `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${pad((now.getFullYear() + 543) % 100)}`;

// what the generators read before 2026-12-15, with the lock on the number range that deadlocked
const OLD_READ = {
  quotation: "SELECT MAX(CAST(SUBSTRING(quotation_no, -3) AS UNSIGNED)) AS maxNo FROM quotations WHERE shop_id = ? AND quotation_no LIKE 'IV%' FOR UPDATE",
  receipt: "SELECT MAX(CAST(SUBSTRING(receipt_no, -3) AS UNSIGNED)) AS maxNo FROM receipts WHERE shop_id = ? AND receipt_no LIKE 'RC%' FOR UPDATE",
  'car sequence': 'SELECT MAX(car_sequence_no) AS maxNo FROM receipts WHERE shop_id = ? FOR UPDATE',
};

let office;
let shopB;
let fixtureA;
let fixtureB;
let warn;

async function emptyShop(shopId) {
  await pool.query('DELETE FROM jobs WHERE shop_id = ?', [shopId]);
  await pool.query('DELETE qi FROM quotation_items qi JOIN quotations q ON q.id = qi.quotation_id WHERE q.shop_id = ?', [shopId]);
  await pool.query('DELETE FROM quotations WHERE shop_id = ?', [shopId]);
  await pool.query('DELETE ri FROM receipt_items ri JOIN receipts r ON r.id = ri.receipt_id WHERE r.shop_id = ?', [shopId]);
  await pool.query('DELETE FROM receipts WHERE shop_id = ?', [shopId]);
}

// two transactions on their own connections; always rolled back and released
async function withTwoTransactions(fn) {
  const conns = [await pool.getConnection(), await pool.getConnection()];
  try {
    for (const conn of conns) {
      // a wrong expectation fails in seconds instead of hanging on the 50 s default lock wait
      await conn.query('SET SESSION innodb_lock_wait_timeout = 5');
      await conn.beginTransaction();
    }
    return await fn(...conns);
  } finally {
    for (const conn of conns) {
      await conn.rollback().catch(() => {});
      await conn.query('SET SESSION innodb_lock_wait_timeout = DEFAULT').catch(() => {});
      conn.release();
    }
  }
}

const insertQuotation = (conn, quotationNo) => conn.query(
  'INSERT INTO quotations (shop_id, quotation_no, quotation_date, customer_id, vehicle_id, mileage) VALUES (?, ?, ?, ?, ?, 0)',
  [shopB.shopId, quotationNo, TODAY, fixtureB.customerId, fixtureB.vehicleId]
);
const insertReceipt = (conn, receiptNo, carSequenceNo) => conn.query(
  `INSERT INTO receipts (shop_id, receipt_no, receipt_date, customer_id, vehicle_id, mileage, total_amount, car_sequence_no)
   VALUES (?, ?, ?, ?, ?, 0, 0, ?)`,
  [shopB.shopId, receiptNo, TODAY, fixtureB.customerId, fixtureB.vehicleId, carSequenceNo]
);

const numberQuotation = async (conn) => insertQuotation(conn, await generateQuotationNo(conn, shopB.shopId));
const numberReceipt = async (conn) => {
  const receiptNo = await generateReceiptNo(conn, shopB.shopId);
  return insertReceipt(conn, receiptNo, await generateCarSequenceNo(conn, shopB.shopId));
};

const post = (token, url, body) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body);
const newQuotation = (token, fixture, extra = {}) => post(token, '/api/quotations', {
  customer_id: fixture.customerId, vehicle_id: fixture.vehicleId, quotation_date: TODAY,
  items: [{ product_name: 'concurrency test', quantity: 1, unit_price: 100 }], ...extra,
});
const newReceipt = (token, fixture) => post(token, '/api/receipts', {
  customer_id: fixture.customerId, vehicle_id: fixture.vehicleId, receipt_date: TODAY, mileage: 0,
  items: [{ product_name_snapshot: 'concurrency test', qty: 1, price: 100 }],
});
const approve = (token, id) => request(app).patch(`/api/quotations/${id}/approve`).set('Authorization', `Bearer ${token}`).send();
const deadlocksLogged = () => warn.mock.calls.filter(([message]) => /deadlock/.test(String(message)));
const statuses = (responses) => responses.map((r) => r.status);
const runningNos = (values) => values.map((v) => Number(v.slice(-3))).sort((a, b) => a - b);

beforeAll(async () => {
  office = await getOfficeToken();
  shopB = await createShop();
  fixtureA = await createCustomerWithVehicle({ namePrefix: 'Document Number Concurrency' });
  const [customerB] = await pool.query(
    "INSERT INTO customers (shop_id, customer_code, customer_name, phone, found_via) VALUES (?, 'DN-B', 'Document Number B', '0800000000', 'returning')",
    [shopB.shopId]
  );
  const [vehicleB] = await pool.query(
    "INSERT INTO vehicles (shop_id, customer_id, brand, model, color, license_plate, mileage) VALUES (?, ?, 'TestBrand', 'TestModel', 'Black', 'DN-B-1', 0)",
    [shopB.shopId, customerB.insertId]
  );
  fixtureB = { customerId: customerB.insertId, vehicleId: vehicleB.insertId };
});

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  warn.mockRestore();
  await emptyShop(shopB.shopId);
  // shop 1 holds the rows of other test files too: only this file's customer
  const mine = [fixtureA.customerId];
  await pool.query('DELETE FROM jobs WHERE customer_id = ?', mine);
  await pool.query('DELETE qi FROM quotation_items qi JOIN quotations q ON q.id = qi.quotation_id WHERE q.customer_id = ?', mine);
  await pool.query('DELETE FROM quotations WHERE customer_id = ?', mine);
  await pool.query('DELETE ri FROM receipt_items ri JOIN receipts r ON r.id = ri.receipt_id WHERE r.customer_id = ?', mine);
  await pool.query('DELETE FROM receipts WHERE customer_id = ?', mine);
});

afterAll(async () => {
  await pool.query('DELETE FROM vehicles WHERE shop_id = ?', [shopB.shopId]);
  await pool.query('DELETE FROM customers WHERE shop_id = ?', [shopB.shopId]);
  await cleanupCustomer(fixtureA.customerId);
  await dropShop(shopB.shopId);
});

describe('root cause: FOR UPDATE on the number range', () => {
  // Both read the range, then the first one inserts into the gap the other one has locked (or is asking for).
  test.each([
    ['quotation', numberQuotation],
    ['receipt', numberReceipt],
    ['car sequence', numberReceipt],
  ])('%s: without the number lock one of two counters gets ER_LOCK_DEADLOCK', async (range, numberAndInsert) => {
    const results = await withTwoTransactions(async (a, b) => {
      await a.query(OLD_READ[range], [shopB.shopId]);
      const second = settle(b.query(OLD_READ[range], [shopB.shopId]).then(() => numberAndInsert(b)));
      await pause(300);
      const first = settle(numberAndInsert(a));
      return Promise.all([first, second]);
    });
    expect(results).toContain('ER_LOCK_DEADLOCK');
  });
});

describe.each([
  ['quotation', numberQuotation],
  ['receipt', numberReceipt],
])('two counters creating the first %s of the day', (type, numberAndInsert) => {
  test('with the number lock first the second one waits, then gets the next number', async () => {
    await withTwoTransactions(async (a, b) => {
      await lockDocumentNumbers(a, shopB.shopId, type);
      let bLocked = false;
      const bTurn = lockDocumentNumbers(b, shopB.shopId, type).then(() => { bLocked = true; });
      await pause(300);
      expect(bLocked).toBe(false); // waits on the lock row, holding nothing else
      await numberAndInsert(a);
      await a.commit();
      await bTurn;
      await numberAndInsert(b);
      await b.commit();
    });
    const [rows] = await pool.query(`SELECT ${type}_no AS no FROM ${type}s WHERE shop_id = ?`, [shopB.shopId]);
    expect(runningNos(rows.map((r) => r.no))).toEqual([1, 2]);
  });
});

describe('lock order', () => {
  test('quotation before receipt, whatever order the caller names them in', async () => {
    const asked = [];
    const conn = { query: async (sql, params) => { asked.push(params[1]); } };
    await lockDocumentNumbers(conn, 1, 'receipt', 'quotation');
    expect(asked).toEqual(['quotation', 'receipt']);
  });

  test('a misspelt document type is refused instead of locking nothing useful', async () => {
    await expect(lockDocumentNumbers({ query: async () => {} }, 1, 'quotations')).rejects.toThrow('bad document type');
    await expect(lockDocumentNumbers({ query: async () => {} }, 1)).rejects.toThrow('bad document type');
  });

  test('one branch does not wait for another, nor quotations for receipts or for the day lock', async () => {
    await withTwoTransactions(async (a, b) => {
      await lockJobDay(a, shopB.shopId, TODAY);
      await lockDocumentNumbers(a, shopB.shopId, 'quotation');
      expect(await settle(lockDocumentNumbers(b, 1, 'quotation'))).toBe('ok');
      expect(await settle(lockDocumentNumbers(b, shopB.shopId, 'receipt'))).toBe('ok');
    });
  });
});

describe('under load', () => {
  // two branches stay under the 10 connections of the pool (db/pool.js)
  const PER_BRANCH = 4;

  test('4 quotations in each of two branches at once: all saved, no deadlock, numbers 1–4 in the new branch', async () => {
    const calls = [];
    for (let i = 0; i < PER_BRANCH; i += 1) calls.push(newQuotation(office, fixtureA), newQuotation(shopB.token, fixtureB));
    const responses = await Promise.all(calls);
    expect(statuses(responses)).toEqual(Array(2 * PER_BRANCH).fill(201));
    expect(deadlocksLogged()).toEqual([]);
    const numbers = (shop) => responses.filter((_, i) => i % 2 === shop).map((r) => r.body.quotation_no);
    expect(runningNos(numbers(1))).toEqual([1, 2, 3, 4]);
    expect(new Set(numbers(0)).size).toBe(PER_BRANCH);
  });

  test('4 receipts in each of two branches at once: all saved, no deadlock, numbers 1–4 in the new branch', async () => {
    const calls = [];
    for (let i = 0; i < PER_BRANCH; i += 1) calls.push(newReceipt(office, fixtureA), newReceipt(shopB.token, fixtureB));
    const responses = await Promise.all(calls);
    expect(statuses(responses)).toEqual(Array(2 * PER_BRANCH).fill(201));
    expect(deadlocksLogged()).toEqual([]);
    const numbers = (shop) => responses.filter((_, i) => i % 2 === shop).map((r) => r.body.receipt_no);
    expect(runningNos(numbers(1))).toEqual([1, 2, 3, 4]);
    expect(new Set(numbers(0)).size).toBe(PER_BRANCH);
    const [cars] = await pool.query('SELECT car_sequence_no AS n FROM receipts WHERE shop_id = ? ORDER BY 1', [shopB.shopId]);
    expect(cars.map((r) => r.n)).toEqual([1, 2, 3, 4]);
  });

  // more saves than the pool has connections: each one used to hold its connection while the price recording
  // after the commit waited for another, so all of them waited for ever
  test('12 quotations in one branch at once (more than the 10 connections): all saved, none hangs', async () => {
    const responses = await Promise.all(Array.from({ length: 12 }, () => newQuotation(shopB.token, fixtureB)));
    expect(statuses(responses)).toEqual(Array(12).fill(201));
    expect(runningNos(responses.map((r) => r.body.quotation_no))).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  }, 30000);

  test('the number preview of the new-document forms neither fails nor breaks the ones being saved', async () => {
    const get = (url) => request(app).get(url).set('Authorization', `Bearer ${shopB.token}`);
    const responses = await Promise.all([
      newQuotation(shopB.token, fixtureB), get('/api/quotations/next-no'), newQuotation(shopB.token, fixtureB), get('/api/quotations/next-no'),
      newReceipt(shopB.token, fixtureB), get('/api/receipts/next-no'), newReceipt(shopB.token, fixtureB), get('/api/receipts/next-no'),
    ]);
    expect(statuses(responses)).toEqual([201, 200, 201, 200, 201, 200, 201, 200]);
    expect(deadlocksLogged()).toEqual([]);
  });

  test('the preview does not wait for a document that is being saved', async () => {
    await withTwoTransactions(async (a) => {
      await numberQuotation(a);
      await numberReceipt(a);
      for (const url of ['/api/quotations/next-no', '/api/receipts/next-no']) {
        const answer = request(app).get(url).set('Authorization', `Bearer ${shopB.token}`).then((r) => r.status);
        expect(await Promise.race([answer, pause(2000).then(() => 'still waiting')])).toBe(200);
      }
    });
  });

  test('one quotation approved twice at the same moment gets one receipt', async () => {
    const { body } = await newQuotation(shopB.token, fixtureB);
    const responses = await Promise.all([approve(shopB.token, body.quotation_id), approve(shopB.token, body.quotation_id)]);
    expect(statuses(responses).sort()).toEqual([200, 400]);
    const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM receipts WHERE shop_id = ?', [shopB.shopId]);
    expect(n).toBe(1);
  });

  // everything that numbers a document, in one branch at once: proves the order of the day lock and the number locks
  test('LINE bot, web quotations, approvals, receipts and new cars together: all saved, no deadlock', async () => {
    const jobIds = [];
    for (let i = 0; i < 2; i += 1) {
      const job = await post(office, '/api/jobs', { vehicle_id: fixtureA.vehicleId, customer_id: fixtureA.customerId, job_date: TODAY });
      expect(job.status).toBe(201);
      jobIds.push(job.body.id);
      const draft = await request(app).patch(`/api/jobs/${job.body.id}/quote-draft`).set('Authorization', `Bearer ${office}`)
        .send({ items: [{ product_name: 'ค่าแรง', quantity: 1, unit_price: 300 }] });
      expect(draft.status).toBe(200);
    }
    const toApprove = await newQuotation(office, fixtureA);

    const suffix = Date.now().toString().slice(-6);
    // paid in the same message: the bot takes the day lock, a quotation number, a job number and a receipt number
    const lineMessage = (i) => {
      const text = [
        `คิว 9${i}`, TODAY_THAI, `ชื่อ:DocNo ${suffix} ${i}`, `เบอโทรศัพท์:08${i}${suffix}0`, 'ยี่ห้อรถ:', 'รุ่นรถ:',
        `ทะเบียนรถ:${i}กข ${suffix.slice(-4)}`, 'สีรถ:', 'เลขไมค์:', 'อาการ:', 'รายการ:', 'ค่าแรง 300', '', '<--สิ้นสุดรายการ-->',
        'ยอดรวม:300', 'มัดจำ:', 'หมายเหตุ:', 'วันนัดหมาย:', '', '<--ลูกค้าชำระเงิน-->', 'ช่องทางการชำระ:เงินสด', 'ลูกค้าชำระเงิน:300',
        'ลูกค้าชำระเงินเรียบร้อย',
      ].join('\n');
      const raw = JSON.stringify({
        destination: 'Utest',
        events: [{
          type: 'message', webhookEventId: `docno-${suffix}-${i}`, replyToken: 'x', timestamp: Date.now(),
          source: { type: 'group', groupId: 'Gtest' }, message: { type: 'text', id: `docno-${suffix}-${i}`, text },
        }],
      });
      const signature = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET).update(raw).digest('base64');
      return request(app).post('/api/line/webhook').set('Content-Type', 'application/json').set('X-Line-Signature', signature).send(raw);
    };

    let lineCustomers = [];
    try {
      const responses = await Promise.all([
        lineMessage(1), newQuotation(office, fixtureA), post(office, `/api/jobs/${jobIds[0]}/quotation/approve`, {}),
        newReceipt(office, fixtureA), approve(office, toApprove.body.quotation_id),
        post(office, '/api/jobs', { vehicle_id: fixtureA.vehicleId, job_date: TODAY }), lineMessage(2),
        post(office, `/api/jobs/${jobIds[1]}/quotation/schedule`, { scheduled_date: TODAY }), newReceipt(office, fixtureA),
      ]);
      expect(statuses(responses)).toEqual([200, 201, 200, 201, 200, 201, 200, 200, 201]);
      expect(deadlocksLogged()).toEqual([]);

      let fromLine = [];
      for (let i = 0; i < 40 && fromLine.length < 2; i += 1) { // the webhook may answer before the message is worked on
        await pause(100);
        [fromLine] = await pool.query(
          `SELECT q.customer_id, q.converted_receipt_id FROM quotations q JOIN customers c ON c.id = q.customer_id
           WHERE q.shop_id = 1 AND c.customer_name LIKE ?`,
          [`DocNo ${suffix} %`]
        );
      }
      lineCustomers = fromLine.map((r) => r.customer_id);
      expect(fromLine).toHaveLength(2);
      expect(fromLine.every((r) => r.converted_receipt_id)).toBe(true);
    } finally {
      for (const id of lineCustomers) {
        await pool.query('DELETE FROM jobs WHERE customer_id = ?', [id]);
        await cleanupCustomer(id);
      }
    }
  });

  const failOnceWithDeadlock = () => {
    lockDocumentNumbers.mockClear();
    lockDocumentNumbers.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 });
    });
  };

  test.each([
    ['quotation', () => newQuotation(shopB.token, fixtureB)],
    ['receipt', () => newReceipt(shopB.token, fixtureB)],
  ])('a deadlock is retried: the %s is still saved, exactly once', async (type, create) => {
    failOnceWithDeadlock();
    const res = await create();
    expect(res.status).toBe(201);
    expect(lockDocumentNumbers).toHaveBeenCalledTimes(2);
    expect(deadlocksLogged()).toHaveLength(1);
    const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM ${type}s WHERE shop_id = ?`, [shopB.shopId]);
    expect(n).toBe(1);
  });

  test('a deadlock is retried for the LINE bot closing a bill too', async () => {
    failOnceWithDeadlock();
    const result = await closeQuotationByQueue({ queue_no: '1', quotation_date: TODAY }, { shopId: shopB.shopId, exactDate: true });
    expect(result.matchCount).toBe(0);
    expect(lockDocumentNumbers).toHaveBeenCalledTimes(2);
  });
});
