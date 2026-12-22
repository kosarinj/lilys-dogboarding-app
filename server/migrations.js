import { query } from './models/db.js'
import { generateBookingCode } from './utils/bookingCode.js'
import { holidaysForYears } from './utils/usHolidays.js'
import { syncHolidayFee } from './services/holidays.js'

export async function runMigrations() {
  console.log('Running database migrations...')

  try {
    // Create settings table if it doesn't exist
    await query(`
      CREATE TABLE IF NOT EXISTS settings (
        id SERIAL PRIMARY KEY,
        setting_key VARCHAR(255) UNIQUE NOT NULL,
        setting_value DECIMAL(10,2) NOT NULL,
        description TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
    console.log('✓ Settings table ready')

    // Insert default settings if they don't exist
    await query(`
      INSERT INTO settings (setting_key, setting_value, description)
      VALUES
        ('dropoff_fee', 20.00, 'Fee for drop-off service'),
        ('pickup_fee', 20.00, 'Fee for pick-up service')
      ON CONFLICT (setting_key) DO NOTHING
    `)
    console.log('✓ Default settings configured')

    // Update existing fee settings to $20 if they're still at $15
    await query(`
      UPDATE settings SET setting_value = 20.00
      WHERE setting_key IN ('dropoff_fee', 'pickup_fee') AND setting_value = 15.00
    `)
    console.log('✓ Updated fee settings to $20')

    // Add months field to dogs table
    await query(`
      ALTER TABLE dogs ADD COLUMN IF NOT EXISTS age_months INTEGER
    `)
    console.log('✓ Added age_months to dogs')

    // Add location field to dogs table
    await query(`
      ALTER TABLE dogs ADD COLUMN IF NOT EXISTS location VARCHAR(50)
    `)
    console.log('✓ Added location to dogs')

    // Add stay_type enum and update stays table
    await query(`
      DO $$ BEGIN
        CREATE TYPE stay_type AS ENUM ('boarding', 'daycare');
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;
    `)
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS stay_type stay_type DEFAULT 'boarding'
    `)
    console.log('✓ Added stay_type to stays')

    // Add check-in and check-out times to stays
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS check_in_time TIME
    `)
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS check_out_time TIME
    `)
    console.log('✓ Added check-in/out times to stays')

    // Add special_price field to stays
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS special_price DECIMAL(10,2)
    `)
    console.log('✓ Added special_price to stays')

    // Add stay_type to rates table (boarding vs daycare)
    await query(`
      ALTER TABLE rates ADD COLUMN IF NOT EXISTS service_type stay_type DEFAULT 'boarding'
    `)
    console.log('✓ Added service_type to rates')

    // Create daycare rates by duplicating existing rates
    // First check if daycare rates already exist
    const daycareCheck = await query(`SELECT COUNT(*) as count FROM rates WHERE service_type = 'daycare'`)
    if (parseInt(daycareCheck.rows[0].count) === 0) {
      await query(`
        INSERT INTO rates (dog_size, rate_type, service_type, price_per_day, created_at, updated_at)
        SELECT dog_size, rate_type, 'daycare'::stay_type, price_per_day * 0.7, created_at, updated_at
        FROM rates
        WHERE service_type = 'boarding'
        ON CONFLICT DO NOTHING
      `)
      console.log('✓ Created daycare rates (70% of boarding rates)')
    } else {
      console.log('✓ Daycare rates already exist')
    }

    // Add status field to dogs table
    await query(`
      DO $$ BEGIN
        CREATE TYPE dog_status AS ENUM ('active', 'deceased');
      EXCEPTION
        WHEN duplicate_object THEN null;
      END $$;
    `)
    await query(`
      ALTER TABLE dogs ADD COLUMN IF NOT EXISTS status dog_status DEFAULT 'active'
    `)
    console.log('✓ Added status to dogs')

    // Add photo_url field to dogs table
    await query(`
      ALTER TABLE dogs ADD COLUMN IF NOT EXISTS photo_url VARCHAR(500)
    `)
    console.log('✓ Added photo_url to dogs')

    // Add age_entry_date to track when age was first recorded
    await query(`
      ALTER TABLE dogs ADD COLUMN IF NOT EXISTS age_entry_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    `)
    console.log('✓ Added age_entry_date to dogs for automatic age tracking')

    // Add drop-off/pick-up service fields to stays table
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS requires_dropoff BOOLEAN DEFAULT false
    `)
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS requires_pickup BOOLEAN DEFAULT false
    `)
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS dropoff_fee DECIMAL(10,2) DEFAULT 0
    `)
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS pickup_fee DECIMAL(10,2) DEFAULT 0
    `)
    console.log('✓ Added requires_dropoff, requires_pickup, dropoff_fee, pickup_fee to stays')

    // Add extra charge fields to stays table
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS extra_charge DECIMAL(10,2)
    `)
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS extra_charge_comments TEXT
    `)
    console.log('✓ Added extra_charge and extra_charge_comments to stays')

    // Add special price comments to stays table
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS special_price_comments TEXT
    `)
    console.log('✓ Added special_price_comments to stays')

    // Add pickup and dropoff fee overrides to dogs table
    await query(`
      ALTER TABLE dogs ADD COLUMN IF NOT EXISTS pickup_fee_override DECIMAL(10,2)
    `)
    await query(`
      ALTER TABLE dogs ADD COLUMN IF NOT EXISTS dropoff_fee_override DECIMAL(10,2)
    `)
    console.log('✓ Added pickup_fee_override and dropoff_fee_override to dogs')

    // Add rover flag to stays table (20% discount when booked through Rover.com)
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS rover BOOLEAN DEFAULT FALSE
    `)
    console.log('✓ Added rover flag to stays')

    // Add is_puppy and puppy_fee to stays table
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS is_puppy BOOLEAN DEFAULT FALSE
    `)
    await query(`
      ALTER TABLE stays ADD COLUMN IF NOT EXISTS puppy_fee DECIMAL(10,2) DEFAULT 0
    `)
    console.log('✓ Added is_puppy and puppy_fee to stays')

    // Add custom_daily_rate to dogs table
    await query(`
      ALTER TABLE dogs ADD COLUMN IF NOT EXISTS custom_daily_rate DECIMAL(10,2)
    `)
    console.log('✓ Added custom_daily_rate to dogs')

    // Split the dog's custom rate into boarding (custom_daily_rate) and daycare
    // (custom_daycare_rate). Until now the one override priced both, so the first
    // time the column appears, copy it across to leave existing prices unchanged.
    const daycareCol = await query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'dogs' AND column_name = 'custom_daycare_rate'
    `)
    if (daycareCol.rows.length === 0) {
      await query('ALTER TABLE dogs ADD COLUMN IF NOT EXISTS custom_daycare_rate DECIMAL(10,2)')
      await query('UPDATE dogs SET custom_daycare_rate = custom_daily_rate WHERE custom_daily_rate IS NOT NULL')
      console.log('✓ Added custom_daycare_rate to dogs (copied from custom_daily_rate)')
    }

    // A dog's own price for a holiday night (e.g. Cedar at $94). When set it
    // replaces "regular rate + holiday surcharge" for that dog's boarding.
    await query('ALTER TABLE dogs ADD COLUMN IF NOT EXISTS custom_holiday_rate DECIMAL(10,2)')
    // The same for a holiday day of daycare.
    await query('ALTER TABLE dogs ADD COLUMN IF NOT EXISTS custom_daycare_holiday_rate DECIMAL(10,2)')

    // Add puppy fee settings
    await query(`
      INSERT INTO settings (setting_key, setting_value, description)
      VALUES
        ('boarding_puppy_fee_regular', 10.00, 'Additional daily fee for puppies (boarding - regular)'),
        ('boarding_puppy_fee_holiday', 15.00, 'Additional daily fee for puppies (boarding - holiday)'),
        ('daycare_puppy_fee_regular', 10.00, 'Additional daily fee for puppies (daycare - regular)'),
        ('daycare_puppy_fee_holiday', 15.00, 'Additional daily fee for puppies (daycare - holiday)')
      ON CONFLICT (setting_key) DO NOTHING
    `)
    console.log('✓ Added puppy fee settings')

    // Change days_count from INTEGER to DECIMAL to support partial days (0.5, 1.5, etc.)
    await query(`
      ALTER TABLE stays ALTER COLUMN days_count TYPE DECIMAL(10,2) USING days_count::DECIMAL(10,2)
    `)
    console.log('✓ Changed days_count to DECIMAL for partial day support')

    // Change bill_items quantity from INTEGER to DECIMAL to support partial days
    await query(`
      ALTER TABLE bill_items ALTER COLUMN quantity TYPE DECIMAL(10,2) USING quantity::DECIMAL(10,2)
    `)
    console.log('✓ Changed bill_items quantity to DECIMAL for partial day support')

    // Add 'custom' to rate_type enum if it exists as an enum
    try {
      await query(`ALTER TYPE rate_type ADD VALUE IF NOT EXISTS 'custom'`)
      console.log('✓ Added custom to rate_type enum')
    } catch (e) {
      // If rate_type is not an enum or already has 'custom', ignore
      console.log('rate_type enum update skipped:', e.message)
    }

    // Auth: ensure the admin_users table + supporting types exist (idempotent)
    await query(`
      DO $$ BEGIN
        CREATE TYPE user_role AS ENUM ('admin', 'staff');
      EXCEPTION WHEN duplicate_object THEN null; END $$;
    `)
    await query(`
      CREATE TABLE IF NOT EXISTS admin_users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        name VARCHAR(255) NOT NULL,
        role user_role DEFAULT 'admin',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
    await query(`CREATE TABLE IF NOT EXISTS app_config (key VARCHAR(64) PRIMARY KEY, value TEXT NOT NULL)`)
    console.log('✓ Auth tables (admin_users, app_config) ready')

    // ── Customer self-booking ────────────────────────────────────────────
    // Each customer gets a permanent booking code, the same shape as bill_code.
    // The link is handed out by Lily, which is what keeps this to people she
    // already boards for — there is no signup, so a stranger has no way in.
    await query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS booking_code VARCHAR(12) UNIQUE`)

    // A request is a stay that hasn't been agreed to yet. Making it a status
    // rather than a separate table means an approved request becomes an
    // ordinary stay with no copying — everything downstream (bills, calendar,
    // analytics) already understands stays.
    // Deliberately NOT wrapped in a DO block: ALTER TYPE ... ADD VALUE can't run
    // inside a transaction on older Postgres, and a DO block is one. Run bare and
    // swallow the duplicate here instead.
    try {
      await query(`ALTER TYPE stay_status ADD VALUE IF NOT EXISTS 'requested'`)
    } catch (e) {
      if (!/already exists|duplicate/i.test(e.message)) console.error('stay_status enum:', e.message)
    }
    // Who asked, and when — so a request can be shown apart from a stay Lily
    // entered herself, and declines keep a reason rather than vanishing.
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS requested_at TIMESTAMP`)
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS decline_reason TEXT`)
    // Payment held against a request. The card is authorized when the request is
    // made and only captured when she approves, so the money is committed
    // without being taken from someone whose dates might be declined.
    // payment_state: null (no card) | authorized | captured | released | expired
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS payment_intent_id VARCHAR(255)`)
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS payment_state VARCHAR(20)`)
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS quoted_total DECIMAL(10,2)`)
    // How a stay was actually settled. bills has this already; stays didn't, and
    // a Venmo marked paid against a stay had nowhere to record that it was Venmo.
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50)`)
    // When the customer was actually told, and how. Without this a manually
    // sent text leaves no trace, so there's no way to tell an approval that was
    // passed on from one that's been sitting unmentioned for two days.
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS notified_at TIMESTAMP`)
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS notified_via VARCHAR(20)`)

    // Backfill codes for existing customers. Done in JS rather than SQL so the
    // alphabet matches the bill codes she already reads out over the phone.
    const missing = await query(`SELECT id FROM customers WHERE booking_code IS NULL`)
    for (const row of missing.rows) {
      // Retry on the vanishingly unlikely collision rather than failing the boot.
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = generateBookingCode()
        try {
          await query(`UPDATE customers SET booking_code = $1 WHERE id = $2`, [code, row.id])
          break
        } catch (e) { if (attempt === 4) console.error('booking code failed for customer', row.id) }
      }
    }
    if (missing.rows.length) console.log(`✓ Booking codes issued to ${missing.rows.length} customer(s)`)

    // Capacity. Stored in the same settings table as the fees, so she can change
    // it without a deploy. max_dogs_per_night is what stops self-booking from
    // overbooking her; max_dog_size is an index into ('small','medium','large')
    // — 2 means large dogs can't be requested, which is her rule today.
    await query(`
      INSERT INTO settings (setting_key, setting_value, description)
      VALUES
        ('max_dogs_per_night', 3, 'How many dogs can be boarded on the same night'),
        ('max_dog_size', 2, 'Largest dog size that can be requested online: 1 small, 2 medium, 3 large')
      ON CONFLICT (setting_key) DO NOTHING
    `)
    console.log('✓ Booking settings ready')

    // ── Holiday calendar ─────────────────────────────────────────────────
    // Boarding over a holiday is worth more and is harder to staff, so those
    // nights carry a surcharge. Kept as dated rows rather than rules because
    // most of these move — Thanksgiving is the fourth Thursday, Easter follows
    // the lunar calendar — and a hand-typed list is right for one year and
    // quietly wrong after that.
    //
    // `enabled` rather than deleting: switching one off should be reversible,
    // and a deleted default would come back on the next seed.
    await query(`
      CREATE TABLE IF NOT EXISTS holidays (
        id SERIAL PRIMARY KEY,
        holiday_date DATE NOT NULL,
        name VARCHAR(120) NOT NULL,
        enabled BOOLEAN DEFAULT true,
        source VARCHAR(20) DEFAULT 'default',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(holiday_date, name)
      )
    `)

    // Seeded a few years ahead and one behind, so past stays can still be
    // re-billed correctly. ON CONFLICT DO NOTHING means a re-run never
    // resurrects something switched off or overwrites a renamed one.
    {
      const thisYear = new Date().getFullYear()
      const seed = holidaysForYears(thisYear - 1, thisYear + 3)
      let added = 0
      for (const h of seed) {
        const r = await query(
          `INSERT INTO holidays (holiday_date, name, source) VALUES ($1, $2, 'default')
           ON CONFLICT (holiday_date, name) DO NOTHING`,
          [h.date, h.name]
        )
        added += r.rowCount || 0
      }
      if (added) console.log(`✓ Seeded ${added} holiday date(s)`)
    }

    await query(`
      INSERT INTO settings (setting_key, setting_value, description)
      VALUES ('holiday_surcharge_per_day', 17.00, 'Extra charge per dog per holiday night')
      ON CONFLICT (setting_key) DO NOTHING
    `)

    // A bill line is either the stay itself or a surcharge attached to it. Both
    // carry the same stay_id, so without this the invoice cannot tell them
    // apart and renders the surcharge as a second boarding line — the stay
    // charged twice. Existing rows are stays.
    await query(`
      ALTER TABLE bill_items ADD COLUMN IF NOT EXISTS item_type VARCHAR(20) DEFAULT 'stay'
    `)
    await query(`UPDATE bill_items SET item_type = 'stay' WHERE item_type IS NULL`)
    console.log('✓ Holiday calendar ready')

    // ── Self-service booking access ──────────────────────────────────────
    // One shared link everybody starts from, so Lily never has to look up and
    // send a personal link again. The link itself proves nothing, so a caller
    // proves the phone number is theirs by receiving a code on it — a number
    // alone would let anyone who knows a client's number see that client's dogs.
    //
    // Rows are kept, not deleted on use, so a code can't be replayed and so a
    // burst of requests for one number is visible rather than silent.
    await query(`
      CREATE TABLE IF NOT EXISTS booking_access_codes (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        phone VARCHAR(32) NOT NULL,
        code_hash VARCHAR(64) NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        attempts INTEGER DEFAULT 0,
        used_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
    await query(`CREATE INDEX IF NOT EXISTS idx_access_codes_phone ON booking_access_codes(phone, created_at)`)
    console.log('✓ Booking access codes ready')

    // The holiday surcharge, carried on the stay rather than worked out only
    // when a bill is raised. A stay is quoted, texted about and counted in
    // "total booked" long before it is billed, and every one of those was
    // reading a number that didn't include it.
    //
    // Kept OUT of total_cost deliberately. total_cost means boarding plus fees
    // in twenty other places — card captures, special-price comparisons, the
    // invoice's own line arithmetic — and quietly changing what it means would
    // break all of them. The bill adds the two together, as it already did.
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS holiday_fee DECIMAL(10,2) DEFAULT 0`)
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS holiday_note VARCHAR(255)`)
    await query(`UPDATE stays SET holiday_fee = 0 WHERE holiday_fee IS NULL`)
    // Holidays she has chosen not to charge for on one stay (e.g. Remi):
    // those nights bill at the stay's ordinary rate. Stored as dates.
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS skipped_holidays TEXT[] DEFAULT '{}'`)

    // Data repair, so it gets its own guard — the migrations below are
    // schema and must still run if a stay in here has something odd about it.
    try {
      // Backfill. Adding the column defaulted every stay that already existed to
      // zero, and nothing rewrites a stay that is never edited again — so the
      // surcharge showed up on invoices, which work it out from the calendar when
      // the bill is raised, and nowhere else. Every stay-level total read low.
      //
      // Two sources, because they carry different authority. A stay that has been
      // billed has an agreed price: take it from the bill's own holiday lines, so
      // the stay can only ever agree with the invoice the customer was sent.
      const billed = await query(`
        SELECT bi.stay_id,
               SUM(bi.total_price) AS total,
               STRING_AGG(bi.description, '; ') AS descriptions
        FROM bill_items bi
        JOIN stays s ON s.id = bi.stay_id
        WHERE bi.item_type = 'holiday' AND COALESCE(s.holiday_fee, 0) = 0
        GROUP BY bi.stay_id
      `)
      for (const row of billed.rows) {
        const note = String(row.descriptions || '')
          .replace(/Holiday surcharge\s*[—-]\s*/g, '') || null
        await query(
          `UPDATE stays SET holiday_fee = $2, holiday_note = $3 WHERE id = $1`,
          [row.stay_id, row.total, note]
        )
      }

      // An unbilled stay has no agreed price yet, so the calendar decides. Scoped
      // to stays that actually touch a holiday night — check-in up to but not
      // including check-out, the same rule the surcharge itself uses — so this is
      // one cheap query on every boot after the first rather than a full re-price.
      const unpriced = await query(`
        SELECT s.id FROM stays s
        WHERE COALESCE(s.holiday_fee, 0) = 0
          AND s.status <> 'cancelled'
          AND s.id NOT IN (SELECT stay_id FROM bill_items WHERE stay_id IS NOT NULL)
          AND EXISTS (
            SELECT 1 FROM holidays h
            WHERE h.enabled = true
              AND h.holiday_date >= s.check_in_date
              AND h.holiday_date <= GREATEST(s.check_in_date, s.check_out_date - 1)
          )
      `)
      for (const row of unpriced.rows) await syncHolidayFee(row.id)

      const backfilled = billed.rows.length + unpriced.rows.length
      if (backfilled) console.log(`✓ Backfilled holiday surcharge on ${backfilled} stay(s)`)
    } catch (e) {
      console.error('Holiday surcharge backfill skipped:', e.message)
    }

    console.log('✓ Stay holiday fee ready')

    // Where the "new request" text goes. app_config, not settings: settings
    // stores DECIMAL rates and a phone number is not a number in that sense —
    // it has a leading + and must not be rounded.
    await query(`CREATE TABLE IF NOT EXISTS app_config (key VARCHAR(64) PRIMARY KEY, value TEXT NOT NULL)`)

    // Photos of a dog, beyond the one that identifies it in a list.
    //
    // dogs.photo_url stays exactly what it was — the avatar, read in a dozen
    // places — because this is an addition, not a replacement. These are the
    // extra pictures Lily takes while a dog is staying, and the starred ones
    // are what that dog's owner sees on their own booking page.
    await query(`
      CREATE TABLE IF NOT EXISTS dog_photos (
        id SERIAL PRIMARY KEY,
        dog_id INTEGER NOT NULL REFERENCES dogs(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        caption VARCHAR(120),
        in_collage BOOLEAN DEFAULT false,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `)
    await query(`CREATE INDEX IF NOT EXISTS idx_dog_photos_dog ON dog_photos(dog_id, sort_order, id)`)

    // Seed each dog's existing avatar into its gallery, once, so the first
    // thing she opens isn't empty. Marked in app_config rather than inferred
    // from the table being empty: a dog whose photos she has since deleted
    // should stay deleted, not have the avatar quietly reappear on every boot.
    const seeded = await query(`SELECT value FROM app_config WHERE key = 'dog_photos_seeded'`)
    if (seeded.rows.length === 0) {
      const r = await query(`
        INSERT INTO dog_photos (dog_id, url, in_collage)
        SELECT d.id, d.photo_url, true
        FROM dogs d
        WHERE d.photo_url IS NOT NULL AND d.photo_url <> ''
      `)
      await query(
        `INSERT INTO app_config (key, value) VALUES ('dog_photos_seeded', $1)
         ON CONFLICT (key) DO NOTHING`,
        [new Date().toISOString()]
      )
      if (r.rowCount) console.log(`✓ Seeded ${r.rowCount} dog photo(s) from existing avatars`)
    }
    console.log('✓ Dog photos ready')

    // When a stay was paid, and when she sent the thank-you for it. The Paid
    // tab is the only record she has of what's come in, so it needs to know
    // the order money arrived in and which customers are still owed a thanks.
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP`)
    await query(`ALTER TABLE stays ADD COLUMN IF NOT EXISTS thanked_at TIMESTAMP`)
    // Stays paid before this existed: updated_at is the best guess there is.
    await query(`
      UPDATE stays SET paid_at = updated_at
      WHERE paid_at IS NULL AND payment_state IN ('paid', 'captured')
    `)
    // Stays on bills marked paid from Billing, which used to settle only the
    // bill. Paid when the bill was last touched. Anything paid before the Paid
    // tab existed counts as already thanked, so "still to thank" starts from
    // what's actually outstanding rather than eight months of history.
    const billPaid = await query(`
      UPDATE stays s
      SET payment_state = 'paid',
          payment_method = COALESCE(s.payment_method, b.payment_method),
          paid_at = COALESCE(s.paid_at, b.updated_at),
          thanked_at = CASE WHEN b.updated_at < '2026-09-14' THEN b.updated_at ELSE s.thanked_at END
      FROM bill_items bi, bills b
      WHERE bi.stay_id = s.id AND b.id = bi.bill_id AND b.status = 'paid'
        AND COALESCE(s.payment_state, '') NOT IN ('paid', 'captured')
    `)
    if (billPaid.rowCount) console.log(`✓ Marked ${billPaid.rowCount} stay(s) paid from their paid bills`)
    console.log('✓ Paid tracking ready')

    // When a customer ticked the texting consent box on /request. Carriers
    // want the opt-in recorded and confirmed, and the confirmation sent once —
    // not on every login code.
    await query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS sms_opted_in_at TIMESTAMP`)
    console.log('✓ SMS opt-in tracking ready')

    console.log('✓ All migrations completed successfully')
  } catch (error) {
    console.error('Migration error:', error.message)
    // Don't throw - allow server to start even if migrations fail
  }
}
