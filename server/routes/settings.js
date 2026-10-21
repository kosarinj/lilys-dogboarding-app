import express from 'express'
import { query } from '../models/db.js'
import { requireAuth } from '../middleware/auth.js'
import { sendSms, isSmsEnabled, toE164, activeProvider, describeVonageSender } from '../services/sms.js'

const router = express.Router()

// GET /api/settings - Get all settings
router.get('/', async (req, res) => {
  try {
    const result = await query('SELECT * FROM settings ORDER BY setting_key')
    res.json(result.rows)
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// POST /api/settings/initialize - Create any missing default settings
router.post('/initialize', requireAuth, async (req, res) => {
  try {
    const defaultSettings = [
      { key: 'dropoff_fee', value: 15.00, description: 'Fee for drop-off service' },
      { key: 'pickup_fee', value: 15.00, description: 'Fee for pick-up service' },
      { key: 'boarding_puppy_fee_regular', value: 10.00, description: 'Additional daily fee for puppies (boarding - regular)' },
      { key: 'boarding_puppy_fee_holiday', value: 15.00, description: 'Additional daily fee for puppies (boarding - holiday)' },
      { key: 'daycare_puppy_fee_regular', value: 10.00, description: 'Additional daily fee for puppies (daycare - regular)' },
      { key: 'daycare_puppy_fee_holiday', value: 15.00, description: 'Additional daily fee for puppies (daycare - holiday)' }
    ]

    // Remove old puppy fee settings if they exist (from previous version)
    await query(`DELETE FROM settings WHERE setting_key IN ('boarding_puppy_fee', 'daycare_puppy_fee')`)

    let created = 0
    let existing = 0

    for (const setting of defaultSettings) {
      const checkResult = await query(
        'SELECT id FROM settings WHERE setting_key = $1',
        [setting.key]
      )

      if (checkResult.rows.length === 0) {
        await query(
          `INSERT INTO settings (setting_key, setting_value, description)
           VALUES ($1, $2, $3)`,
          [setting.key, setting.value, setting.description]
        )
        created++
        console.log(`Created setting: ${setting.key} = ${setting.value}`)
      } else {
        existing++
      }
    }

    res.json({
      success: true,
      message: `Settings initialized: ${created} created, ${existing} already existed`,
      created,
      existing
    })
  } catch (error) {
    console.error('Error initializing settings:', error)
    res.status(500).json({ error: error.message })
  }
})

/**
 * GET /api/settings/sms/status — is texting actually configured?
 *
 * Reports which pieces are present without ever returning the auth token.
 * "Nothing arrived" has several possible causes and they need different fixes;
 * this separates "not configured" from "configured but the send failed".
 */
router.get('/sms/status', requireAuth, (req, res) => {
  const provider = activeProvider()
  const twilioFrom = process.env.TWILIO_PHONE_NUMBER || null
  const vFrom = process.env.VONAGE_FROM_NUMBER || process.env.VONAGE_PHONE_NUMBER || null
  res.json({
    enabled: isSmsEnabled(),
    provider,                      // which one would actually be used
    vonage: {
      apiKeySet: !!process.env.VONAGE_API_KEY,
      apiSecretSet: !!process.env.VONAGE_API_SECRET,
      fromNumber: vFrom,
      // Validated in the sms service so the rule lives with the sender it
      // describes, and so it can be tested without standing up a route.
      fromLooksValid: describeVonageSender(vFrom).valid,
      fromNote: describeVonageSender(vFrom).note,
    },
    twilio: {
      accountSid: process.env.TWILIO_ACCOUNT_SID
        ? String(process.env.TWILIO_ACCOUNT_SID).slice(0, 6) + '...' : null,
      authTokenSet: !!process.env.TWILIO_AUTH_TOKEN,
      fromNumber: twilioFrom,
      // Twilio rejects anything not in E.164, and a from-number typed as
      // 855-801-9854 fails every send with an error that never mentions format.
      fromLooksValid: !!twilioFrom && /^[+]\d{10,15}$/.test(twilioFrom),
    },
  })
})

/**
 * POST /api/settings/sms/test — send one text and report exactly what happened.
 *
 * Takes Twilio out of the booking flow so a failure can be attributed. Returns
 * Twilio's own error verbatim, because "unverified", "not a mobile number" and
 * "blocked as spam" each need a different response and a generic failure
 * message hides which one it was.
 */
router.post('/sms/test', requireAuth, async (req, res) => {
  try {
    const { phone } = req.body || {}
    if (!phone) return res.status(400).json({ error: 'phone is required' })
    const normalized = toE164(phone)
    const result = await sendSms(phone, "Test from Lily's Dog Boarding — if you got this, texting works.")
    res.json({ input: phone, normalized, ...result })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * Lily's own number, for the "new booking request" text.
 *
 * app_config rather than the settings table: settings values are DECIMAL, and a
 * phone number has a leading + and must not be rounded.
 */
router.get('/owner/phone', requireAuth, async (req, res) => {
  try {
    const r = await query(`SELECT value FROM app_config WHERE key = 'owner_phone'`)
    res.json({ phone: r.rows[0]?.value || '' })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

router.put('/owner/phone', requireAuth, async (req, res) => {
  try {
    const { phone } = req.body || {}
    // Empty clears it, which is how she turns the notification off.
    if (!phone) {
      await query(`DELETE FROM app_config WHERE key = 'owner_phone'`)
      return res.json({ phone: '' })
    }
    const e164 = toE164(phone)
    if (!e164) return res.status(400).json({ error: 'That does not look like a phone number.' })
    await query(
      `INSERT INTO app_config (key, value) VALUES ('owner_phone', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [e164]
    )
    res.json({ phone: e164 })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * The business email and service area shown on the public home page and in the
 * policies. The texting registration wants a contact address and a phone that
 * can be matched to the brand's own website, so both have to be published.
 */
const PUBLIC_DETAIL_KEYS = { email: 'business_email', location: 'business_location' }

router.get('/business', requireAuth, async (req, res) => {
  try {
    const r = await query(
      `SELECT key, value FROM app_config WHERE key IN ('business_email', 'business_location')`)
    const c = Object.fromEntries(r.rows.map(x => [x.key, x.value]))
    res.json({ email: c.business_email || '', location: c.business_location || '' })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

router.put('/business', requireAuth, async (req, res) => {
  try {
    const out = {}
    for (const [field, key] of Object.entries(PUBLIC_DETAIL_KEYS)) {
      if (!(field in (req.body || {}))) continue
      const value = String(req.body[field] ?? '').trim()
      if (field === 'email' && value && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
        return res.status(400).json({ error: 'That does not look like an email address.' })
      }
      // Empty clears it — the page then leaves that line out rather than
      // publishing a blank.
      if (value) {
        await query(
          `INSERT INTO app_config (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, value])
      } else {
        await query(`DELETE FROM app_config WHERE key = $1`, [key])
      }
      out[field] = value
    }
    res.json(out)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// The catch-all /:key routes go last. Express matches in order, so defined
// first they swallowed /business: loading the public email/town 404'd and
// saving them failed with "Invalid setting_value", leaving the brand website
// without an email for the texting registration.
// GET /api/settings/:key - Get setting by key
router.get('/:key', async (req, res) => {
  try {
    const { key } = req.params
    const result = await query('SELECT * FROM settings WHERE setting_key = $1', [key])
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Setting not found' })
    }
    res.json(result.rows[0])
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// PUT /api/settings/:key - Update setting
router.put('/:key', requireAuth, async (req, res) => {
  try {
    const { key } = req.params
    const { setting_value } = req.body

    if (setting_value === undefined || setting_value === null || setting_value < 0) {
      return res.status(400).json({ error: 'Invalid setting_value' })
    }

    const result = await query(
      `UPDATE settings
       SET setting_value = $1, updated_at = CURRENT_TIMESTAMP
       WHERE setting_key = $2
       RETURNING *`,
      [setting_value, key]
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Setting not found' })
    }

    res.json(result.rows[0])
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

export default router
