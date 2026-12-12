// Facebook inbox Beta: reading appointment details out of a chat (utils/fbBookingExtract.js).
// Layer 1 (rules) is tested directly; layer 2 (Claude) is always a mock here — no real API call in tests.
delete process.env.ANTHROPIC_API_KEY;
const {
  extractRules, extractBooking, validateAi, parseMessageRules,
} = require('../src/utils/fbBookingExtract');

// Saturday 12 Dec 2026, 10:00 in Bangkok
const TODAY = '2026-12-12';
const AT = Date.parse('2026-12-12T03:00:00Z');
const msgs = (...texts) => texts.map((text, i) => ({ text, sentAtMs: AT + i * 60_000 }));
const noAi = async () => null;

describe('layer 1: rules', () => {
  test('1. one message with everything', () => {
    const r = extractRules(msgs('สวัสดีครับ จะเข้าไปเปลี่ยนโช๊ควันเสาร์ที่ 20 นี้ครับ รถ vios ทะเบียน 1กข 2345 ชื่อสมชาย'), TODAY);
    expect(r).toMatchObject({
      customer_name: 'สมชาย', vehicle_model: 'vios', plate: '1กข2345', appointment_date: '2026-12-20',
    });
  });

  test('2. four separate messages in any order', () => {
    const r = extractRules(msgs('กท 5678 กรุงเทพ', 'แจ๊ส ปี 15', 'นัด 22/12', 'คุณเอ'), TODAY);
    expect(r).toMatchObject({
      customer_name: 'คุณเอ', plate: 'กท5678', plate_province: 'กรุงเทพมหานคร', appointment_date: '2026-12-22',
    });
    expect(r.vehicle_model).toBeNull(); // "แจ๊ส ปี 15" has no keyword — left to layer 2
  });

  test('3. "พรุ่งนี้" then name + model + plate in the next message', () => {
    const r = extractRules(msgs('พรุ่งนี้เช้าเข้าได้ไหมครับ', 'ชื่อบอย civic fc 3กก9999'), TODAY);
    expect(r).toMatchObject({ customer_name: 'บอย', plate: '3กก9999', appointment_date: '2026-12-13' });
  });

  test('4. labelled fields, Buddhist year, next year', () => {
    const r = extractRules(msgs('ชื่อ: นิด รุ่น: ฟอร์จูนเนอร์ ทะเบียน: ขก 1234 ขอนแก่น วันที่: 5 ม.ค. 70'), TODAY);
    expect(r).toEqual({
      customer_name: 'นิด', phone: null, vehicle_model: 'ฟอร์จูนเนอร์', plate: 'ขก1234', plate_province: 'ขอนแก่น',
      appointment_date: '2027-01-05', appointment_time: null,
    });
  });

  test('5. a price question holds nothing', () => {
    const r = extractRules(msgs('ราคาเปลี่ยนลูกหมากเท่าไหร่ครับ'), TODAY);
    expect(Object.values(r).every((v) => v === null)).toBe(true);
  });

  test('real-chat shape: "วันจันทร์ที่ 14 ช่วง 10.00", then "name phone" + plate on the next line', () => {
    const r = extractRules(msgs('วันไหนคนน้อย คิวไม่เยอะบ้างค่ะ', 'วันจันทร์ที่ 14 ช่วง 10.00', 'ได้ไหม', 'เอ 0812345678\n7กข1234'), TODAY);
    expect(r).toMatchObject({ customer_name: 'เอ', phone: '081-234-5678', plate: '7กข1234', appointment_date: '2026-12-14', appointment_time: '10:00' });
    // a dotted number without a time word stays a price, not a time
    expect(extractRules(msgs('ราคา 10.00 บาท'), TODAY).appointment_time).toBeNull();
  });

  test('phone: mobile / landline with dashes or spaces; prices, short numbers and dates are not phones', () => {
    const p = (t) => extractRules(msgs(t), TODAY).phone;
    expect(p('โทร 095-369-2992 ครับ')).toBe('095-369-2992');
    expect(p('เบอร์ 08 1234 5678')).toBe('081-234-5678');
    expect(p('ร้าน 02-123-4567')).toBe('02-123-4567');
    expect(p('ราคา 15000 บาท')).toBeNull();
    expect(p('โทร 0812')).toBeNull();
    expect(p('01234567890')).toBeNull();
    expect(p('นัด 20/12/2569')).toBeNull();
  });

  test('6. a phone number is not a plate', () => {
    expect(extractRules(msgs('โทร 0812345678'), TODAY).plate).toBeNull();
    expect(extractRules(msgs('โทร 0812'), TODAY).plate).toBeNull();
    expect(extractRules(msgs('ปีกนก 2 ข้าง ราคา 1500 บาท'), TODAY).plate).toBeNull();
    expect(extractRules(msgs('นัด 22/12'), TODAY).plate).toBeNull();
  });

  test('plate forms', () => {
    const plate = (t) => parseMessageRules(t, TODAY).plate;
    expect(plate('1กก-9999')).toBe('1กก9999');
    expect(plate('ทะเบียน1กข2345')).toBe('1กข2345');
    expect(plate('รถ 2ขว6196 ครับ')).toBe('2ขว6196');
    expect(plate('ญฬ8037')).toBe('ญฬ8037');
  });

  test('date forms', () => {
    const date = (t) => parseMessageRules(t, TODAY).appointment_date;
    expect(date('20/12')).toBe('2026-12-20');
    expect(date('20/12/69')).toBe('2026-12-20');
    expect(date('20/12/2569')).toBe('2026-12-20');
    expect(date('20 ธ.ค.')).toBe('2026-12-20');
    expect(date('20 ธันวา')).toBe('2026-12-20');
    expect(date('วันเสาร์นี้')).toBe('2026-12-12'); // today is Saturday
    expect(date('วันจันทร์')).toBe('2026-12-14');
    expect(date('เสาร์หน้า')).toBe('2026-12-19');
    expect(date('พรุ่งนี้')).toBe('2026-12-13');
    expect(date('มะรืนนี้')).toBe('2026-12-14');
    expect(date('3/1')).toBe('2027-01-03'); // January has passed this year → next year
    expect(date('31/2')).toBeNull();
  });

  test('time forms', () => {
    const time = (t) => parseMessageRules(t, TODAY).appointment_time;
    expect(time('9 โมง')).toBe('09:00');
    expect(time('บ่ายสอง')).toBe('14:00');
    expect(time('บ่าย 3 โมง')).toBe('15:00');
    expect(time('4 โมงเย็น')).toBe('16:00');
    expect(time('10:30')).toBe('10:30');
    expect(time('13.30 น.')).toBe('13:30');
    expect(time('เที่ยง')).toBe('12:00');
    expect(time('20 ธ.ค. 10 โมง')).toBe('10:00');
  });

  test('a later message changes the date; a date in the past is dropped', () => {
    expect(extractRules(msgs('นัด 20/12', 'ขอเปลี่ยนเป็น 22/12'), TODAY).appointment_date).toBe('2026-12-22');
    expect(extractRules(msgs('มาเมื่อ 1/12/2569'), TODAY).appointment_date).toBeNull();
  });

  test('"ขอบคุณครับ" is not a name', () => {
    expect(extractRules(msgs('ขอบคุณครับ'), TODAY).customer_name).toBeNull();
  });
});

describe('layer 2: the model answer is checked again', () => {
  test('bad shapes become null', () => {
    const r = validateAi({
      customer_name: 'x'.repeat(200), vehicle_brand: 'Honda', vehicle_model: 12, plate: '0812345678', plate_province: 'ดาวอังคาร',
      appointment_date: '2026-02-30', appointment_time: '25:00', confidence: 'high',
    }, TODAY);
    expect(r).toEqual({
      customer_name: null, phone: null, vehicle_brand: 'Honda', vehicle_model: null, plate: null, plate_province: null,
      appointment_date: null, appointment_time: null,
    });
  });

  test('past dates and dates more than 120 days ahead are dropped', () => {
    expect(validateAi({ appointment_date: '2026-12-01' }, TODAY).appointment_date).toBeNull();
    expect(validateAi({ appointment_date: '2027-06-01' }, TODAY).appointment_date).toBeNull();
    expect(validateAi({ appointment_date: '2027-01-05' }, TODAY).appointment_date).toBe('2027-01-05');
  });

  test('null / garbage from the model is fine', () => {
    expect(validateAi(null, TODAY).plate).toBeNull();
    expect(validateAi('not json', TODAY).plate).toBeNull();
  });
});

describe('both layers', () => {
  test('case 2: the model adds the model name; rules keep the plate and date', async () => {
    const ai = jest.fn(async () => ({
      customer_name: 'เอ', vehicle_brand: 'Honda', vehicle_model: 'Jazz ปี 15', plate: 'กท9999', plate_province: null,
      appointment_date: '2026-12-25', appointment_time: null, confidence: 'medium',
    }));
    const r = await extractBooking(msgs('กท 5678 กรุงเทพ', 'แจ๊ส ปี 15', 'นัด 22/12', 'คุณเอ'), { today: TODAY, ai });
    expect(ai).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({
      customer_name: 'เอ', vehicle_brand: 'Honda', vehicle_model: 'Jazz ปี 15',
      plate: 'กท5678', plate_province: 'กรุงเทพมหานคร', appointment_date: '2026-12-22', missing_fields: [], hasAny: true,
    });
  });

  test('case 3: the model reads "civic fc"', async () => {
    const ai = async () => ({
      customer_name: 'บอย', vehicle_brand: 'Honda', vehicle_model: 'Civic FC', plate: '3กก9999', plate_province: null,
      appointment_date: '2026-12-13', appointment_time: null, confidence: 'high',
    });
    const r = await extractBooking(msgs('พรุ่งนี้เช้าเข้าได้ไหมครับ', 'ชื่อบอย civic fc 3กก9999'), { today: TODAY, ai });
    expect(r).toMatchObject({ vehicle_model: 'Civic FC', plate: '3กก9999', appointment_date: '2026-12-13', missing_fields: [] });
  });

  test('case 5: a price question makes no draft, even when the model is asked', async () => {
    const ai = async () => ({
      customer_name: null, vehicle_brand: null, vehicle_model: null, plate: null, plate_province: null,
      appointment_date: null, appointment_time: null, confidence: 'low',
    });
    const r = await extractBooking(msgs('ราคาเปลี่ยนลูกหมากเท่าไหร่ครับ'), { today: TODAY, ai });
    expect(r.hasAny).toBe(false);
    expect(r.missing_fields).toEqual(['customer_name', 'vehicle_model', 'plate', 'appointment_date']);
  });

  test('case 6: a phone number makes no draft', async () => {
    const r = await extractBooking(msgs('โทร 0812345678'), { today: TODAY, ai: noAi });
    expect(r.hasAny).toBe(false);
  });

  test('the model failing or missing: rules alone', async () => {
    const broken = async () => { throw new Error('API down'); };
    const r = await extractBooking(msgs('นัด 22/12 ทะเบียน 1กข 2345'), { today: TODAY, ai: broken });
    expect(r).toMatchObject({ plate: '1กข2345', appointment_date: '2026-12-22', hasAny: true });
    expect(r.missing_fields).toEqual(['customer_name', 'vehicle_model']);
  });

  test('all four found by rules: the model is not called', async () => {
    const ai = jest.fn(noAi);
    await extractBooking(msgs('ชื่อ: นิด รุ่น: ฟอร์จูนเนอร์ ทะเบียน: ขก 1234 ขอนแก่น วันที่: 5 ม.ค. 70'), { today: TODAY, ai });
    expect(ai).not.toHaveBeenCalled();
  });
});
