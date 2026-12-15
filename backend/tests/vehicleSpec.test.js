const request = require('supertest');
const { createApp } = require('../src/app');
const pool = require('../src/db/pool');
const { cleanEngineSize, cleanTransmission } = require('../src/utils/vehicleSpec');
const { getOfficeToken, createCustomerWithVehicle, cleanupCustomer } = require('./helpers');

const app = createApp();

afterAll(async () => {
  await pool.end();
});

describe('cleanEngineSize / cleanTransmission', () => {
  test.each([
    ['1.8', '1.8'], [' 1.8 ', '1.8'], ['1.8L', '1.8'], ['2', '2.0'], ['1800', '1.8'], ['1,800 cc', '1.8'], ['1498', '1.5'],
    ['2.5  Hybrid', '2.5 Hybrid'], ['ไฟฟ้า (EV)', 'ไฟฟ้า (EV)'], ['', null], [null, null], [undefined, null], ['x'.repeat(21), undefined],
  ])('engine %p → %p', (typed, saved) => {
    expect(cleanEngineSize(typed)).toBe(saved);
  });

  test.each([['auto', 'auto'], ['manual', 'manual'], ['', null], [null, null], ['cvt', undefined]])('gearbox %p → %p', (typed, saved) => {
    expect(cleanTransmission(typed)).toBe(saved);
  });
});

describe('engine size + gearbox of a car', () => {
  let token;
  let fixture;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const specNow = async (id) => (await pool.query('SELECT engine_size, transmission FROM vehicles WHERE id = ?', [id]))[0][0];

  beforeAll(async () => { token = await getOfficeToken(); });
  beforeEach(async () => { fixture = await createCustomerWithVehicle({ namePrefix: 'Vehicle Spec' }); });
  afterEach(async () => {
    await pool.execute('DELETE FROM jobs WHERE vehicle_id = ?', [fixture.vehicleId]);
    await cleanupCustomer(fixture.customerId);
  });

  const create = (body) => request(app).post('/api/vehicles').set(auth())
    .send({ customer_id: fixture.customerId, brand: 'Honda', model: 'Civic', ...body });
  const put = (body) => request(app).put(`/api/vehicles/${fixture.vehicleId}`).set(auth())
    .send({ brand: 'Toyota', model: 'Vios', ...body });

  test('saved with a new car, and optional', async () => {
    const withSpec = await create({ engine_size: '1800', transmission: 'manual' });
    expect(withSpec.status).toBe(201);
    expect(await specNow(withSpec.body.data.id)).toEqual({ engine_size: '1.8', transmission: 'manual' });
    const without = await create({});
    expect(without.status).toBe(201);
    expect(await specNow(without.body.data.id)).toEqual({ engine_size: null, transmission: null });
  });

  test('a form that does not send them keeps them; an empty value clears them', async () => {
    expect((await put({ engine_size: '1.5', transmission: 'auto' })).status).toBe(200);
    expect((await put({ color: 'แดง' })).status).toBe(200);
    expect(await specNow(fixture.vehicleId)).toEqual({ engine_size: '1.5', transmission: 'auto' });
    expect((await put({ engine_size: '', transmission: '' })).status).toBe(200);
    expect(await specNow(fixture.vehicleId)).toEqual({ engine_size: null, transmission: null });
  });

  test('values that are not valid are refused', async () => {
    expect((await create({ transmission: 'cvt' })).status).toBe(400);
    expect((await put({ engine_size: 'x'.repeat(21) })).status).toBe(400);
  });

  test('shown on the job, the queue list and the service history', async () => {
    await put({ engine_size: '2.0', transmission: 'auto' });
    const job = await request(app).post('/api/jobs').set(auth()).send({ vehicle_id: fixture.vehicleId, customer_id: fixture.customerId });
    const spec = { engine_size: '2.0', transmission: 'auto' };
    const detail = await request(app).get(`/api/jobs/${job.body.id}`).set(auth());
    expect(detail.body.data).toMatchObject(spec);
    const list = await request(app).get('/api/jobs').set(auth());
    expect(list.body.data.find((j) => j.id === job.body.id)).toMatchObject(spec);
    const history = await request(app).get(`/api/vehicle-history/${fixture.vehicleId}`).set(auth());
    expect(history.body.data.vehicle).toMatchObject(spec);
  });
});
