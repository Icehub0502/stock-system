// Engine size and gearbox of a car, typed in the add-queue form (utils/vehicleSpec.js).
//   vehicles.engine_size    '1.8', '2.5 Hybrid', 'EV' ...; NULL = not given
//   vehicles.transmission   'auto' | 'manual'; NULL = not given
async function columnExists(conn, table, column) {
  const [rows] = await conn.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1`,
    [table, column]
  );
  return rows.length > 0;
}

async function migrateVehicleSpec(conn) {
  if (!(await columnExists(conn, 'vehicles', 'engine_size'))) {
    await conn.query('ALTER TABLE vehicles ADD COLUMN engine_size VARCHAR(20) DEFAULT NULL');
  }
  if (!(await columnExists(conn, 'vehicles', 'transmission'))) {
    await conn.query('ALTER TABLE vehicles ADD COLUMN transmission VARCHAR(10) DEFAULT NULL');
  }
}

module.exports = { migrateVehicleSpec };
