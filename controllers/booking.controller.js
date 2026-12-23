'use strict';
const { v4: uuidv4 } = require('uuid');
const Joi = require('joi');
const pool = require('../db/pool');
const { pushColumnFilters, pushSearch, FilterError, FULL_NAME, normValue, likeValue } = require('../services/bookingFilters.service');
const { parsePhone, phoneNorm: toPhoneNorm, phoneKeys, displayPhone } = require('../utils/phone');
const { bookingsWorkbook } = require('../services/bookingExport.service');

const MAX_BULK = 1000;

// Collapse stray spaces in single-line fields before anything is stored or matched,
// so "Gaurav " and "Gaurav" are always the same customer.
const SINGLE_LINE_FIELDS = [
  'firstName', 'lastName', 'phone', 'email', 'socialMedia', 'area', 'freebie', 'promo', 'adInteracted',
  'companionFirstName', 'companionLastName', 'companionPhone', 'companionFreebie', 'companionArea',
];
const cleanLine = (v) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v;
const cleanBookingInput = (body) => {
  const d = { ...body };
  for (const k of SINGLE_LINE_FIELDS) if (k in d) d[k] = cleanLine(d[k]);
  return d;
};
// An email is a real address or "N/A" when the client gave none (stored as "N/A")
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_RULE = 'Email must be a valid address (with @) or N/A';
const cleanEmail = (v) => {
  const e = String(v ?? '').trim();
  if (!e) return { value: '' };
  if (/^n\/?a$/i.test(e)) return { value: 'N/A' };
  return EMAIL_PATTERN.test(e) ? { value: e } : { error: EMAIL_RULE };
};
const PHONE_FIELDS = [['phone', 'Phone'], ['companionPhone', 'Companion number']];
const VALIDATION_STATUSES = ['Approved', 'Pending', 'Rejected'];

// A bad filter is the caller's mistake (400), anything else is ours (500)
const sendError = (res, err, label, message) => {
  if (err instanceof FilterError) return res.status(400).json({ error: err.message });
  console.error(`${label}:`, err);
  return res.status(500).json({ error: message });
};

// Validation schema for booking creation
const bookingSchema = Joi.object({
  branch:              Joi.string().required(),
  status:              Joi.string().default('Scheduled'),
  firstName:           Joi.string().trim().required(),
  lastName:            Joi.string().trim().required(),
  age:                 Joi.number().integer().min(1).max(150).required(),
  phone:               Joi.string().trim().required(),
  socialMedia:         Joi.string().allow('', null).optional(),
  email:               Joi.string().allow('', null).optional(),   // freeform — agents may write "N/A" or leave blank
  treatment:           Joi.string().required(),
  area:                Joi.string().allow('', null).optional(),
  freebie:             Joi.string().allow('', null).optional(),
  date:                Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),  // YYYY-MM-DD
  time:                Joi.string().pattern(/^\d{2}:\d{2}$/).required(),        // HH:MM (24h)
  paymentMode:         Joi.string().required(),
  totalPrice:          Joi.number().min(0).required(),
  gender:              Joi.string().valid('Male', 'Female').required(),
  companionFirstName:  Joi.string().allow('', null).optional(),
  companionLastName:   Joi.string().allow('', null).optional(),
  companionAge:        Joi.alternatives().try(Joi.number().integer().min(1), Joi.string().allow('')).optional(),
  companionFreebie:    Joi.string().allow('', null).optional(),
  companionTreatment:  Joi.string().allow('', null).optional(),
  companionGender:     Joi.string().valid('Male', 'Female', '').allow('', null).optional(),
  companionArea:       Joi.string().allow('', null).optional(),
  companionPhone:      Joi.string().allow('', null).optional(),
  promo:               Joi.string().max(200).allow('', null).optional(),
  bookingDetails:      Joi.string().allow('', null).optional(),
  adInteracted:        Joi.string().allow('', null).optional(),
  remarks:             Joi.string().allow('', null).optional(),
  followUpDate:        Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow('', null).optional(),
  agent:               Joi.string().required(),
  isOts:               Joi.boolean().default(false),
  isCompanion:         Joi.boolean().default(false),
  isPromoHunter:       Joi.boolean().default(false),
  isAdId:              Joi.boolean().default(false),
  isMetaConversion:    Joi.boolean().default(false)
});

// ── Activity log helper ───────────────────────────────────────────────────────
async function logActivity(bookingId, user, action, changes = {}) {
  try {
    await pool.query(
      `INSERT INTO booking_activity_log (booking_id, user_id, user_name, action, changes)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        bookingId,
        user?.userId || null,
        user?.name   || user?.email || 'System',
        action,
        JSON.stringify(changes)
      ]
    );
  } catch (err) {
    console.error('Activity log write failed:', err.message);
  }
}

const normDate = v => {
  if (v == null) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return '';
  // Use UTC methods — PostgreSQL DATE columns come back as midnight UTC, so UTC parts = stored date
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
};

// Appends the "Booked On" (booking_date) and Appointment-date filters shared by
// the Master Bookings table (getOldBookings) and its CSV export (exportBookings),
// so the two never drift. Mutates conds/params; returns the next param index.
const pushBookingDateFilters = (conds, params, idx, q) => {
  const TODAY = "(NOW() AT TIME ZONE 'Asia/Manila')::date";

  // Booked On — filters by booking_date (the date agents enter, shown in the table)
  if (q.createdStartDate && q.createdEndDate) {
    conds.push(`booking_date >= $${idx++}::date AND booking_date <= $${idx++}::date`);
    params.push(q.createdStartDate, q.createdEndDate);
  } else if (q.createdDateRange && q.createdDateRange !== 'all') {
    const r = q.createdDateRange;
    if      (r === 'today')     conds.push(`booking_date = ${TODAY}`);
    else if (r === 'yesterday') conds.push(`booking_date = ${TODAY} - 1`);
    else if (r === 'thisWeek')  conds.push(`booking_date >= DATE_TRUNC('week', ${TODAY})::date AND booking_date <= ${TODAY}`);
    else if (r === 'thisMonth') conds.push(`DATE_TRUNC('month', booking_date) = DATE_TRUNC('month', ${TODAY})`);
    else if (r === 'lastMonth') conds.push(`DATE_TRUNC('month', booking_date) = DATE_TRUNC('month', ${TODAY} - INTERVAL '1 month')`);
    else {
      const d = { last7: 7, last30: 30, last90: 90 }[r];
      if (d) conds.push(`booking_date >= ${TODAY} - INTERVAL '${d} days'`);
    }
  }

  // Appointment date
  if (q.appointmentStartDate && q.appointmentEndDate) {
    conds.push(`appointment_date >= $${idx++}::date AND appointment_date <= $${idx++}::date`);
    params.push(q.appointmentStartDate, q.appointmentEndDate);
  } else if (q.appointmentDateRange && q.appointmentDateRange !== 'all') {
    const r = q.appointmentDateRange;
    if      (r === 'today')     conds.push(`appointment_date = ${TODAY}`);
    else if (r === 'yesterday') conds.push(`appointment_date = ${TODAY} - 1`);
    else if (r === 'tomorrow')  conds.push(`appointment_date = ${TODAY} + 1`);
    else if (r === 'thisWeek')  conds.push(`appointment_date >= ${TODAY} AND appointment_date <= ${TODAY} + (6 - EXTRACT(DOW FROM ${TODAY})::int)`);
    else if (r === 'next7')     conds.push(`appointment_date >= ${TODAY} AND appointment_date <= ${TODAY} + 7`);
    else if (r === 'next30')    conds.push(`appointment_date >= ${TODAY} AND appointment_date <= ${TODAY} + 30`);
    else if (r === 'last7')     conds.push(`appointment_date >= ${TODAY} - 7 AND appointment_date < ${TODAY}`);
    else if (r === 'last30')    conds.push(`appointment_date >= ${TODAY} - 30 AND appointment_date < ${TODAY}`);
    else if (r === 'last90')    conds.push(`appointment_date >= ${TODAY} - 90 AND appointment_date < ${TODAY}`);
    else if (r === 'thisMonth') conds.push(`DATE_TRUNC('month', appointment_date) = DATE_TRUNC('month', ${TODAY})`);
    else if (r === 'lastMonth') conds.push(`DATE_TRUNC('month', appointment_date) = DATE_TRUNC('month', ${TODAY} - INTERVAL '1 month')`);
  }

  return idx;
};

// Appends the Branch / Status / Agent / Gender filters shared by getOldBookings and
// exportBookings. Each text field supports an include list ("A,B"), the legacy
// "NOT:A,B" prefix, and a separate <field>Not param so an "is" and an "is not"
// filter on the SAME field can be active together (#6 team request).
const pushTextFilters = (conds, params, idx, q) => {
  const split = (v) => String(v || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const apply = (raw, notRaw, colExpr) => {
    let exc = split(notRaw);
    let inc = [];
    const val = (raw || '').trim();
    if (val && val !== 'All') {
      if (val.startsWith('NOT:')) exc = exc.concat(split(val.slice(4)));
      else inc = split(val);
    }
    if (inc.length) { conds.push(`${colExpr} = ANY($${idx++}::text[])`); params.push(inc); }
    if (exc.length) { conds.push(`NOT (${colExpr} = ANY($${idx++}::text[]))`); params.push(exc); }
  };
  apply(q.branch, q.branchNot, 'LOWER(branch)');
  apply(q.status, q.statusNot, 'LOWER(booking_status)');
  apply(q.agent,  q.agentNot,  `LOWER(COALESCE(agent,''))`);
  if (q.gender && q.gender !== 'All') {
    conds.push(`LOWER(COALESCE(gender,'')) = $${idx++}`);
    params.push(q.gender.toLowerCase());
  }
  return idx;
};

// Extra Master Bookings filters (treatment, payment, validation queues, contact
// coverage, flags, follow-ups, age/price ranges). Shared by getOldBookings and
// exportBookings so the table and its CSV always agree.
const pushAdvancedFilters = (conds, params, idx, q) => {
  const list = (v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
  const lower = (v) => list(v).map(x => x.toLowerCase());
  const inNotIn = (incRaw, excRaw, colExpr) => {
    const inc = lower(incRaw), exc = lower(excRaw);
    if (inc.length) { conds.push(`${colExpr} = ANY($${idx++}::text[])`); params.push(inc); }
    if (exc.length) { conds.push(`NOT (${colExpr} = ANY($${idx++}::text[]))`); params.push(exc); }
  };
  inNotIn(q.treatment, q.treatmentNot, `LOWER(TRIM(COALESCE(treatment,'')))`);
  inNotIn(q.underageStatus, q.underageStatusNot, `LOWER(COALESCE(underage_status,'approved'))`);
  inNotIn(q.dbStatus, q.dbStatusNot, `LOWER(COALESCE(db_status,'approved'))`);

  // Payment mode — stored free-text ("Cash Payment", "Cash", "Credit Card"…), so match by family
  const PAY = {
    cash:    `payment_mode ILIKE '%cash%'`,
    credit:  `payment_mode ILIKE '%credit%'`,
    debit:   `payment_mode ILIKE '%debit%'`,
    unknown: `(NULLIF(TRIM(payment_mode),'') IS NULL OR payment_mode ILIKE 'no data')`,
  };
  const payIn = lower(q.paymentMode).map(k => PAY[k]).filter(Boolean);
  const payNot = lower(q.paymentModeNot).map(k => PAY[k]).filter(Boolean);
  if (payIn.length)  conds.push(`(${payIn.join(' OR ')})`);
  if (payNot.length) conds.push(`NOT (${payNot.join(' OR ')})`);

  // Contact coverage
  const HAS_P = `NULLIF(phone_norm,'') IS NOT NULL`, HAS_E = `NULLIF(email_norm,'') IS NOT NULL`;
  const CONTACT = {
    both:      `${HAS_P} AND ${HAS_E}`,
    phoneOnly: `${HAS_P} AND NOT ${HAS_E}`,
    emailOnly: `${HAS_E} AND NOT ${HAS_P}`,
    hasPhone:  HAS_P,
    none:      `NOT ${HAS_P} AND NOT ${HAS_E}`,
  };
  if (CONTACT[q.contact]) conds.push(`(${CONTACT[q.contact]})`);

  // Flags — "is" = every selected flag set, "is not" = none of them set
  const FLAG = {
    promohunter: 'is_promo_hunter', companion: 'is_companion', ots: 'is_ots',
    cancelvalidated: 'cancel_validation', followup: '(follow_up_date IS NOT NULL)',
  };
  for (const k of lower(q.flags).map(x => x.replace(/[^a-z]/g, ''))) if (FLAG[k]) conds.push(`COALESCE(${FLAG[k]}, false)`);
  for (const k of lower(q.flagsNot).map(x => x.replace(/[^a-z]/g, ''))) if (FLAG[k]) conds.push(`NOT COALESCE(${FLAG[k]}, false)`);

  // Follow-up due
  const TODAY = "(NOW() AT TIME ZONE 'Asia/Manila')::date";
  const FU = {
    today:   `follow_up_date = ${TODAY}`,
    overdue: `follow_up_date < ${TODAY}`,
    next7:   `follow_up_date > ${TODAY} AND follow_up_date <= ${TODAY} + 7`,
    any:     `follow_up_date IS NOT NULL`,
  };
  if (FU[q.followUp]) conds.push(FU[q.followUp]);

  // Numeric ranges
  const num = (v) => (v === undefined || v === null || v === '' || isNaN(Number(v))) ? null : Number(v);
  const range = (min, max, col) => {
    if (num(min) !== null) { conds.push(`${col} >= $${idx++}`); params.push(num(min)); }
    if (num(max) !== null) { conds.push(`${col} <= $${idx++}`); params.push(num(max)); }
  };
  range(q.ageMin, q.ageMax, 'age');
  range(q.priceMin, q.priceMax, 'total_price');
  return idx;
};

// ── Per-widget "refine" filters ──────────────────────────────────────────────
// Each report widget can carry conditions on branch / status / agent / date-range,
// with is / isNot / isLike operators, combined by AND or OR. They REFINE (narrow)
// the widget's built-in formula — evaluated per row in JS during aggregation.
const _apptStr = row => row.appointment_date ? new Date(row.appointment_date).toISOString().slice(0, 10) : null;
const _bookedStr = row => row.booking_date ? new Date(row.booking_date).toISOString().slice(0, 10) : null;
// Manila "today" as YYYY-MM-DD, and a day-shift helper for date presets.
const _phToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
const _shiftStr = (baseStr, days) => {
  const d = new Date(baseStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
// Does date string `d` fall in the named preset window, relative to `today`?
// Presets mirror Monday's date filter values (is Today / is not Tomorrow / …).
const matchDatePreset = (d, preset, today) => {
  if (!d) return false;
  switch (preset) {
    case 'today':     return d === today;
    case 'yesterday': return d === _shiftStr(today, -1);
    case 'tomorrow':  return d === _shiftStr(today, 1);
    case 'next7':     return d >= today && d <= _shiftStr(today, 7);
    case 'thisWeek': {
      // Mon–Sun week containing today.
      const dow = new Date(today + 'T00:00:00Z').getUTCDay(); // 0=Sun..6=Sat
      const start = _shiftStr(today, -((dow + 6) % 7));
      return d >= start && d <= _shiftStr(start, 6);
    }
    case 'past':   return d < today;
    case 'future': return d > today;
    default:       return true; // unknown preset → don't constrain
  }
};
// Values may be a single value or an array (multi-select). Normalize to an array.
const _asArr = v => Array.isArray(v) ? v : (v == null || v === '' ? [] : [v]);
const evalWidgetCondition = (row, c, ctx) => {
  const op  = c.op || 'is';
  const today = (ctx && ctx.today) || _phToday();
  const txt = (field) => {
    const cell = String(row[field] || '').toLowerCase();
    const vals = _asArr(c.value).map(v => String(v).toLowerCase().trim()).filter(Boolean);
    if (!vals.length) return true;
    // Multi-select: "is" = equals any, "is not" = equals none, "is like" = contains any.
    if (op === 'isNot')  return vals.every(v => cell !== v);
    if (op === 'isLike') return vals.some(v => cell.includes(v));
    return vals.some(v => cell === v);
  };
  if (c.field === 'branch') return txt('branch');
  if (c.field === 'status') return txt('booking_status');
  if (c.field === 'agent')  return txt('agent');
  if (c.field === 'treatment') return txt('treatment');
  // Date fields: bookingSchedule → appointment_date, bookedOn → booking_date.
  // (dateRange kept as an alias of bookingSchedule for backward compatibility.)
  if (c.field === 'bookingSchedule' || c.field === 'dateRange' || c.field === 'bookedOn') {
    const d = c.field === 'bookedOn' ? _bookedStr(row) : _apptStr(row);
    // Custom {from,to} range (single object value).
    if (c.value && !Array.isArray(c.value) && typeof c.value === 'object') {
      const from = c.value.from, to = c.value.to;
      const inRange = !!d && (!from || d >= from) && (!to || d <= to);
      return op === 'isNot' ? !inRange : inRange;
    }
    const presets = _asArr(c.value).filter(v => typeof v === 'string');
    if (!presets.length) return true;
    const inAny = presets.some(p => matchDatePreset(d, p, today)); // is any selected preset
    return op === 'isNot' ? !inAny : inAny;
  }
  return true;
};
const matchesWidgetFilter = (row, filter, ctx) => {
  if (!filter || !Array.isArray(filter.conditions) || filter.conditions.length === 0) return true;
  const rs = filter.conditions.map(c => evalWidgetCondition(row, c, ctx));
  return String(filter.logic).toLowerCase() === 'or' ? rs.some(Boolean) : rs.every(Boolean);
};
const parseWidgetFilters = (q) => { try { return JSON.parse(q.filters || '{}') || {}; } catch { return {}; } };
const parseSingleFilter  = (q) => { try { return q.filter ? JSON.parse(q.filter) : null; } catch { return null; } };
const widgetCtx = () => ({ today: _phToday() });

// Placeholder emails entered when a client has no real address (e.g. n/a@gmail.com,
// na@gmail.com). Many unrelated clients share these, so they must NOT drive Promo
// Hunter matching — normalize them to '' ("no email") for both storage and matching.
const PLACEHOLDER_EMAIL_LOCALS = new Set(['n/a', 'na', 'none', 'noemail', 'nil', 'n.a', 'n-a']);
const normalizeEmail = (email) => {
  const e = (email || '').toLowerCase().trim();
  if (!e) return '';
  const local = e.split('@')[0];
  return PLACEHOLDER_EMAIL_LOCALS.has(local) ? '' : e;
};

const normalizeGender = v => {
  const l = (v || '').toLowerCase();
  if (l === 'female') return 'Female';
  if (l === 'male')   return 'Male';
  return v || '';
};

const normalizePaymentMode = v => {
  const l = (v || '').toLowerCase();
  if (l.startsWith('cash'))   return 'Cash';
  if (l.startsWith('debit'))  return 'Debit';
  if (l.startsWith('credit')) return 'Credit';
  return v || '';
};

// Columns editable from the table. `single` ones identify a customer, so they are
// never written to several bookings at once.
const BULK_FIELDS = {
  status:             { label: 'Status', col: 'booking_status', type: 'text', required: true, max: 60 },
  branch:             { label: 'Branch', col: 'branch', type: 'text', required: true, max: 100 },
  agent:              { label: 'Agent', col: 'agent', type: 'text', required: true, max: 100 },
  treatment:          { label: 'Treatment', col: 'treatment', type: 'text', required: true, max: 200 },
  promo:              { label: 'Promo', col: 'promo', type: 'text', max: 200 },
  area:               { label: 'Treatment Area', col: 'area', type: 'text', max: 100 },
  freebie:            { label: 'Freebie', col: 'freebie', type: 'text', max: 200 },
  paymentMode:        { label: 'Payment Mode', col: 'payment_mode', type: 'text', required: true },
  totalPrice:         { label: 'Price', col: 'total_price', type: 'price' },
  age:                { label: 'Age', col: 'age', type: 'age' },
  gender:             { label: 'Gender', col: 'gender', type: 'text', oneOf: ['Male', 'Female'] },
  date:               { label: 'Appointment Date', col: 'appointment_date', type: 'date', required: true },
  time:               { label: 'Appointment Time', col: 'appointment_time', type: 'time', required: true },
  bookingDate:        { label: 'Booked On', col: 'booking_date', type: 'date', required: true },
  followUpDate:       { label: 'Follow-up Date', col: 'follow_up_date', type: 'date' },
  adInteracted:       { label: 'Ad Interacted', col: 'ad_interacted', type: 'text', max: 200 },
  bookingDetails:     { label: 'Booking Details', col: 'booking_details', type: 'multiline' },
  remarks:            { label: 'Remarks', col: 'remarks', type: 'multiline' },
  purchaseDetails:    { label: 'Purchase Details', col: 'purchase_details', type: 'multiline' },
  companionTreatment: { label: 'Companion Treatment', col: 'companion_treatment', type: 'text', max: 200 },
  companionAge:       { label: 'Companion Age', col: 'companion_age', type: 'age' },
  companionGender:    { label: 'Companion Gender', col: 'companion_gender', type: 'text', oneOf: ['Male', 'Female'] },
  companionFreebie:   { label: 'Companion Freebie', col: 'companion_freebie', type: 'text', max: 200 },
  companionArea:      { label: 'Companion Area', col: 'companion_area', type: 'text', max: 100 },
  underageStatus:     { label: 'Underage Status', col: 'underage_status', type: 'text', required: true, oneOf: ['Approved', 'Pending', 'Rejected'] },
  dbStatus:           { label: 'Double Booking Status', col: 'db_status', type: 'text', required: true, oneOf: ['Approved', 'Pending', 'Rejected'] },
  cancelValidation:   { label: 'Cancel Validation', col: 'cancel_validation', type: 'bool' },
  isOts:              { label: 'OTS', col: 'is_ots', type: 'bool' },
  isCompanion:        { label: 'With Companion', col: 'is_companion', type: 'bool' },
  isAdId:             { label: 'Ad ID Status', col: 'is_ad_id', type: 'bool' },
  isMetaConversion:   { label: 'Meta Conversion', col: 'is_meta_conversion', type: 'bool' },
  isPromoHunter:      { label: 'Promo Hunter', col: 'is_promo_hunter', type: 'bool' },
  isHighPriority:     { label: 'High Priority', col: 'is_high_priority', type: 'bool' },
  doNotCall:          { label: 'Do Not Call', col: 'do_not_call', type: 'bool' },
  firstName:          { label: 'First Name', col: 'first_name', type: 'text', required: true, max: 100, single: true },
  lastName:           { label: 'Last Name', col: 'last_name', type: 'text', required: true, max: 100, single: true },
  phone:              { label: 'Phone', col: 'phone', type: 'phone', required: true, single: true },
  email:              { label: 'Email', col: 'email', type: 'email', max: 200, single: true },
  socialMedia:        { label: 'Instagram', col: 'social_media', type: 'text', max: 200, single: true },
  companionFirstName: { label: 'Companion First Name', col: 'companion_first_name', type: 'text', max: 100, single: true },
  companionLastName:  { label: 'Companion Last Name', col: 'companion_last_name', type: 'text', max: 100, single: true },
  companionPhone:     { label: 'Companion Number', col: 'companion_phone', type: 'phone', single: true },
};
const IDENTITY_COLS = new Set(['first_name', 'last_name', 'phone', 'email', 'social_media', 'companion_first_name', 'companion_last_name']);

const parseBulkValue = (def, raw) => {
  if (def.type === 'bool') return typeof raw === 'boolean' ? { value: raw } : { error: 'must be checked or unchecked' };
  const v = def.type === 'multiline' ? String(raw ?? '').trim() : cleanLine(String(raw ?? ''));
  if (!v) return def.required || def.type === 'price' ? { error: 'cannot be empty' } : { value: null };
  if (def.max && v.length > def.max) return { error: `must be ${def.max} characters or fewer` };
  if (def.oneOf && !def.oneOf.includes(v)) return { error: `must be one of ${def.oneOf.join(', ')}` };
  switch (def.type) {
    case 'price': { const n = Number(v); return Number.isFinite(n) && n >= 0 ? { value: Math.round(n * 100) / 100 } : { error: 'must be 0 or more' }; }
    case 'age':   { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 150 ? { value: n } : { error: 'must be between 1 and 150' }; }
    case 'date':  return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) ? { value: v } : { error: 'is not a valid date' };
    case 'time':  return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? { value: formatTime12h(v) } : { error: 'is not a valid time' };
    case 'phone': return parsePhone(v);
    case 'email': { const e = cleanEmail(v); return e.error ? { error: 'must be a valid address (with @) or N/A' } : { value: e.value }; }
    default:      return { value: v };
  }
};

// ── Master Bookings totals row ──────────────────────────────────────────────
const US = `COALESCE(underage_status, 'Approved')`;
const DS = `COALESCE(db_status, 'Approved')`;
const SALE_SQL = `LOWER(TRIM(booking_status)) IN ('arrived & bought', 'comeback & bought', 'arrived not potential')`;
const SUMMARY_COLUMNS = [
  // [key, grouping flag, value column, tidy-up so case variants share one segment]
  ['status',         'g_status', 'booking_status', v => (v || '').trim()],
  ['promo',          'g_promo',  'promo',          v => (v || '').trim().toUpperCase()],
  // Payment Mode sometimes holds pasted notes; anything but the three modes or blank is "Other"
  ['paymentMode',    'g_pay',    'payment_mode',   v => { const m = normalizePaymentMode(v); return ['Cash', 'Debit', 'Credit', ''].includes(m) ? m : 'Other'; }],
  ['gender',         'g_gender', 'gender',         v => { const g = normalizeGender(v); return ['Female', 'Male', ''].includes(g) ? g : 'Other'; }],
  ['underageStatus', 'g_us',     'us',             v => v],
  ['dbStatus',       'g_ds',     'ds',             v => v],
];
function buildListSummary(rows, grand, withPrice) {
  const columns = {};
  for (const [key, flag, col, tidy] of SUMMARY_COLUMNS) {
    const merged = new Map();   // lower-case value → { value, count }; most common spelling wins
    for (const r of rows.filter(x => !x[flag])) {
      const value = tidy(r[col]) || '';
      const k = value.toLowerCase();
      const m = merged.get(k) || { value, count: 0, best: 0 };
      if (r.n > m.best) { m.value = value; m.best = r.n; }
      m.count += r.n;
      merged.set(k, m);
    }
    columns[key] = [...merged.values()].map(({ value, count }) => ({ value, count })).sort((a, b) => b.count - a.count);
  }
  return {
    total: grand.n,
    withAge: grand.ages || 0,
    avgAge: grand.ages ? +(grand.age_sum / grand.ages).toFixed(1) : null,
    ...(withPrice ? { priceSum: +(grand.price || 0).toFixed(2), salesSum: +(grand.sales || 0).toFixed(2) } : {}),
    columns,
  };
}

// WHERE shared by the Master Bookings table, its CSV export and "select all matching",
// so all three always describe exactly the same rows.
const buildListWhere = (q) => {
  const str = (v) => (v || '').trim();
  const conds = ["record_status != 'DELETED'"], params = [];
  let idx = pushTextFilters(conds, params, 1, {
    branch: str(q.branch), branchNot: q.branchNot,
    status: str(q.status), statusNot: q.statusNot,
    agent:  str(q.agent),  agentNot:  q.agentNot,
    gender: str(q.gender),
  });
  idx = pushBookingDateFilters(conds, params, idx, q);
  idx = pushAdvancedFilters(conds, params, idx, q);
  idx = pushColumnFilters(conds, params, idx, q.cf);
  pushSearch(conds, params, idx, q.search);
  return { where: `WHERE ${conds.join(' AND ')}`, params };
};

// Columns of the Master Bookings export, in order
const EXPORT_COLS = [
  ['Record ID','record_id'], ['Created At','created_at'], ['Branch','branch'],
  ['Status','booking_status'], ['Booking Date','booking_date'], ['Booking Time','booking_time'],
  ['Appointment Date','appointment_date'],
  ['Appointment Time','appointment_time'], ['First Name','first_name'],
  ['Last Name','last_name'], ['Age','age'], ['Gender','gender'],
  ['Phone','phone'], ['Email','email'], ['Social Media','social_media'],
  ['Treatment','treatment'], ['Promo','promo'], ['Area','area'], ['Freebie','freebie'],
  ['Total Price','total_price'], ['Payment Mode','payment_mode'],
  ['Agent','agent'], ['Ad Interacted','ad_interacted'],
  ['Booking Details','booking_details'], ['Remarks','remarks'],
  ['Purchase Details','purchase_details'],
  ['Companion First Name','companion_first_name'],
  ['Companion Last Name','companion_last_name'],
  ['Companion Number','companion_phone'],
  ['Companion Age','companion_age'], ['Companion Gender','companion_gender'],
  ['Companion Freebie','companion_freebie'], ['Companion Treatment','companion_treatment'],
  ['OTS','is_ots'], ['Ad ID Status (incorrect)','is_ad_id'], ['Meta Conversion','is_meta_conversion'], ['Companion Flag','is_companion'],
  ['High Priority','is_high_priority'], ['Promo Hunter Status','promo_hunter_status'],
  ['Follow-up Date','follow_up_date'],
];

class BookingController {

  // ── createBooking ──────────────────────────────────────────────────────────
  async createBooking(req, res) {
    try {
      const { error, value } = bookingSchema.validate(cleanBookingInput(req.body || {}));
      if (error) return res.status(400).json({ error: error.details[0].message });

      const d = value;
      const email = cleanEmail(d.email);
      if (email.error) return res.status(400).json({ error: email.error });
      d.email = email.value;
      // Every number is stored in one format ("0917 123 4567")
      for (const [k, label] of PHONE_FIELDS) {
        const phone = parsePhone(d[k]);
        if (phone.error) return res.status(400).json({ error: `${label} ${phone.error}` });
        d[k] = phone.value;
      }
      // Guard against any client-side float drift on the price (e.g. 599.98 for 600) — store clean 2-decimal pesos.
      if (typeof d.totalPrice === 'number') d.totalPrice = Math.round(d.totalPrice * 100) / 100;
      const recordId = `BK-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${uuidv4().slice(0,8).toUpperCase()}`;
      const now      = new Date();

      // Parse appointment date + time into separate DB columns
      const appointmentDate = d.date;  // YYYY-MM-DD
      const appointmentTime = formatTime12h(d.time); // "HH:MM" → "H:MM AM/PM"

      // booking_date/time = when this booking was created, in Philippine time (UTC+8)
      const phFmt       = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' });
      const phTimeFmt   = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hour12: false });
      const bookingDate = phFmt.format(now);                  // "YYYY-MM-DD"
      const bookingTime = formatTime12h(phTimeFmt.format(now)); // "HH:MM" → "H:MM AM/PM"

      // Promo hunter check
      const promoResult = await checkPromoHunter(
        d.firstName, d.lastName, d.email, d.phone, d.socialMedia,
        d.companionFirstName, d.companionLastName
      );

      // Keep the real appointment status; "promo hunter" is a separate flag (customer trait),
      // set by auto-detection OR a manual toggle from the form — never overwrites the status.
      const finalStatus   = d.status || 'Scheduled';
      const isPromoHunter = d.isPromoHunter === true || promoResult.status === 'Promo hunter';

      // Underage Status: auto-Approved for clients 27 and over, Pending for 26 and
      // below (or missing age) so only those need manual validation. Double Booking
      // Status always starts Pending (team rule, CRM fixes PDF item 6/3).
      const underageStatus = Number(d.age) >= 27 ? 'Approved' : 'Pending';

      // Normalized fields
      const emailNorm   = normalizeEmail(d.email);
      const phoneNorm   = toPhoneNorm(d.phone);
      const socialNorm  = (d.socialMedia  || '').toLowerCase().trim();
      const fullName    = normValue(`${d.firstName} ${d.lastName}`);
      const companionFN = (d.companionFirstName || '').trim() && (d.companionLastName || '').trim()
        ? `${d.companionFirstName} ${d.companionLastName}`.toLowerCase().trim()
        : '';

      await pool.query(`
        INSERT INTO bookings (
          record_id, record_status, created_at,
          branch, booking_status,
          booking_date, booking_time, appointment_date, appointment_time,
          first_name, last_name, age, gender,
          phone, email, social_media,
          treatment, area, freebie, total_price, payment_mode,
          companion_treatment, companion_first_name, companion_last_name,
          companion_age, companion_gender, companion_freebie, companion_area,
          agent, booking_details, remarks, ad_interacted,
          email_norm, phone_norm, social_norm, full_name_norm, companion_full_name_norm,
          promo_hunter_status, match_reason, matched_source, matched_row, last_checked_at,
          is_ots, is_ad_id, is_companion, is_high_priority, is_meta_conversion, is_promo_hunter,
          follow_up_date, underage_status, db_status,
          promo, companion_phone
        ) VALUES (
          $1,'ACTIVE',$2,
          $3,$4,
          $5,$6,$7,$8,
          $9,$10,$11,$12,
          $13,$14,$15,
          $16,$17,$18,$19,$20,
          $21,$22,$23,
          $24,$25,$26,$27,
          $28,$29,$30,$31,
          $32,$33,$34,$35,$36,
          $37,$38,$39,$40,$2,
          $42,$46,$43,false,$47,$44,
          $41,$45,'Pending',
          $48,$49
        )`,
        [
          recordId, now,
          d.branch, finalStatus,
          bookingDate, bookingTime, appointmentDate, appointmentTime,
          d.firstName, d.lastName, d.age, d.gender,
          d.phone, d.email || null, d.socialMedia || null,
          d.treatment, d.area || null, d.freebie || null, d.totalPrice, d.paymentMode,
          d.companionTreatment || null, d.companionFirstName || null, d.companionLastName || null,
          d.companionAge || null, d.companionGender || null, d.companionFreebie || null, d.companionArea || null,
          d.agent, d.bookingDetails || null, d.remarks || null, d.adInteracted || null,
          emailNorm, phoneNorm, socialNorm, fullName, companionFN,
          promoResult.status, promoResult.matchReason || null, promoResult.matchedSource || null, promoResult.matchedRow || null,
          d.followUpDate || null,
          d.isOts === true,        // $42 is_ots
          d.isCompanion === true,  // $43 is_companion
          isPromoHunter,           // $44 is_promo_hunter
          underageStatus,          // $45 underage_status (age ≥ 27 → Approved)
          d.isAdId === true,           // $46 is_ad_id (ad ID was entered incorrectly)
          d.isMetaConversion === true, // $47 is_meta_conversion
          d.promo || null,             // $48
          d.companionPhone || null     // $49
        ]
      );

      await logActivity(recordId, req.user, 'CREATED', {
        branch: { to: d.branch }, booking_status: { to: finalStatus },
        treatment: { to: d.treatment }, total_price: { to: d.totalPrice }
      });

      res.status(201).json({
        message: 'Booking created successfully',
        booking: {
          recordId,
          ...d,
          promoHunterStatus: promoResult.status,
          isPromoHunter,
          finalStatus
        }
      });
    } catch (err) {
      console.error('Create booking error:', err);
      res.status(500).json({ error: 'Failed to create booking' });
    }
  }

  // ── getOldBookings ─────────────────────────────────────────────────────────
  async getOldBookings(req, res) {
    try {
      const page      = Math.max(1, parseInt(req.query.page)  || 1);
      const limit     = Math.min(500, parseInt(req.query.limit) || 50);
      const sortOrder = req.query.sortOrder  || 'newest';
      const sortField = req.query.sortField  || 'appointment_date';

      const { where: WHERE, params } = buildListWhere(req.query);
      const ORDER  = sortOrder === 'oldest' ? 'ASC' : 'DESC';
      const OFFSET = (page - 1) * limit;
      const ALLOWED_SORT = { appointment_date: 'appointment_date', booking_date: 'booking_date', age: 'age' };
      const SORT_COL = ALLOWED_SORT[sortField] || 'appointment_date';
      // Secondary sort by the matching time column, parsed from "10:00 AM" text into a
      // real time so it orders chronologically (not lexically). Malformed times sort last.
      const TIME_COL = { appointment_date: 'appointment_time', booking_date: 'booking_time' }[SORT_COL];
      // Times are stored either 12-hour ("9:19 AM") or 24-hour ("09:19") — parse both.
      let TIME_SORT = '';
      if (TIME_COL) {
        const parsed = `CASE
              WHEN ${TIME_COL} ~* '(AM|PM)'            THEN to_timestamp(${TIME_COL}, 'HH12:MI AM')::time
              WHEN ${TIME_COL} ~ '^[0-9]{1,2}:[0-9]{2}$' THEN to_timestamp(${TIME_COL}, 'HH24:MI')::time
              ELSE NULL END`;
        // "Booked On" (booking_date): when booking_time is blank, fall back to the
        // creation time so those rows still order chronologically instead of dropping to the bottom.
        const expr = SORT_COL === 'booking_date'
          ? `COALESCE(${parsed}, (created_at AT TIME ZONE 'Asia/Manila')::time)`
          : parsed;
        TIME_SORT = `, ${expr} ${ORDER} NULLS LAST`;
      }

      const [{ rows: sumRows }, { rows }] = await Promise.all([
        // Totals row: every matching booking, not just this page. One pass, a count per
        // value for each coloured column, plus the grand total (all GROUPING bits set).
        pool.query(`
          SELECT GROUPING(booking_status) AS g_status, GROUPING(promo) AS g_promo,
                 GROUPING(payment_mode) AS g_pay, GROUPING(gender) AS g_gender,
                 GROUPING(${US}) AS g_us, GROUPING(${DS}) AS g_ds,
                 booking_status, promo, payment_mode, gender, ${US} AS us, ${DS} AS ds,
                 COUNT(*)::int AS n,
                 COUNT(*) FILTER (WHERE age > 0)::int AS ages,
                 COALESCE(SUM(age) FILTER (WHERE age > 0), 0)::float AS age_sum,
                 COALESCE(SUM(total_price), 0)::float AS price,
                 COALESCE(SUM(total_price) FILTER (WHERE ${SALE_SQL}), 0)::float AS sales
          FROM bookings ${WHERE}
          GROUP BY GROUPING SETS ((booking_status), (promo), (payment_mode), (gender), (${US}), (${DS}), ())`, params),
        pool.query(`
          SELECT
            record_id, created_at, branch, booking_status AS status,
            appointment_date, appointment_time,
            first_name, last_name, age, gender,
            treatment, area, freebie, companion_treatment,
            total_price, payment_mode,
            phone, social_media, email, agent,
            booking_details, ad_interacted,
            companion_first_name, companion_last_name, companion_age, companion_gender,
            companion_freebie, companion_area,
            promo_hunter_status,
            cancel_validation, underage_cancellation, underage_status, db_status,
            remarks, purchase_details, promo, companion_phone,
            is_ots, is_ad_id, is_companion, is_high_priority, is_meta_conversion, is_promo_hunter,
            do_not_call, is_rescheduled,
            follow_up_date, booking_date, booking_time,
            to_char(created_at AT TIME ZONE 'Asia/Manila', 'FMHH12:MI AM') AS created_time_ph
          FROM bookings ${WHERE}
          ORDER BY ${SORT_COL} ${ORDER} NULLS LAST${TIME_SORT}, created_at ${ORDER}
          LIMIT ${limit} OFFSET ${OFFSET}
        `, params)
      ]);

      const grand      = sumRows.find(r => r.g_status && r.g_promo && r.g_pay && r.g_gender && r.g_us && r.g_ds) || { n: 0 };
      const total      = grand.n;
      const totalPages = Math.ceil(total / limit);
      const summary    = buildListSummary(sumRows, grand, req.user?.role !== 'Agent');

      const bookings = rows.map(r => ({
        recordId:           r.record_id,
        rowNumber:          r.record_id,   // backward-compat alias
        timestamp:          r.created_at,
        branch:             r.branch             || '',
        status:             r.status             || '',
        date:               normDate(r.appointment_date),
        time:               r.appointment_time   || '',
        firstName:          r.first_name         || '',
        lastName:           r.last_name          || '',
        age:                r.age                ?? '',
        gender:             normalizeGender(r.gender),
        treatment:          r.treatment          || '',
        area:               r.area               || '',
        freebie:            r.freebie            || '',
        companionTreatment: r.companion_treatment || '',
        totalPrice:         parseFloat(r.total_price) ?? 0,
        paymentMode:        normalizePaymentMode(r.payment_mode),
        phone:              r.phone              || '',
        socialMedia:        r.social_media        || '',
        email:              r.email              || '',
        agent:              r.agent              || '',
        bookingDetails:     r.booking_details     || '',
        adInteracted:       r.ad_interacted       || '',
        companionFirstName: r.companion_first_name  || '',
        companionLastName:  r.companion_last_name   || '',
        companionAge:       r.companion_age         ?? '',
        companionGender:    normalizeGender(r.companion_gender),
        companionFreebie:   r.companion_freebie     || '',
        companionArea:      r.companion_area        || '',
        promoHunterStatus:  r.promo_hunter_status   || '',
        cancelValidation:   r.cancel_validation     || false,
        underageValidation: r.underage_cancellation || false,
        underageStatus:     r.underage_status      || 'Approved',
        dbStatus:           r.db_status            || 'Approved',
        remarks:            r.remarks              || '',
        purchaseDetails:    r.purchase_details      || '',
        promo:              r.promo                 || '',
        companionPhone:     r.companion_phone       || '',
        isOts:             r.is_ots              || false,
        isAdId:            r.is_ad_id            || false,
        isCompanion:       r.is_companion        || false,
        isHighPriority:    r.is_high_priority    || false,
        isMetaConversion:  r.is_meta_conversion  || false,
        isPromoHunter:     r.is_promo_hunter     || false,
        doNotCall:         r.do_not_call         || false,
        isRescheduled:     r.is_rescheduled      || false,
        followUpDate:       normDate(r.follow_up_date) || null,
        bookingDate:        normDate(r.booking_date)   || null,
        bookingTime:        r.booking_time             || '',   // actual value (used by the edit form)
        // Display-only: show the creation time when no booking_time was captured (#6).
        // Kept separate so editing an unrelated field never persists this fallback as real data.
        bookingTimeDisplay: r.booking_time || r.created_time_ph || '',
      }));

      res.json({
        bookings,
        summary,
        pagination: { page, limit, total, totalPages, hasNext: page < totalPages, hasPrev: page > 1 }
      });
    } catch (err) {
      sendError(res, err, 'Get old bookings error', 'Failed to fetch bookings');
    }
  }

  // ── getBookingById ─────────────────────────────────────────────────────────
  async getBookingById(req, res) {
    try {
      const { id } = req.params;

      const { rows } = await pool.query(
        `SELECT * FROM bookings WHERE record_id = $1 AND record_status != 'DELETED'`,
        [id]
      );

      if (!rows.length) return res.status(404).json({ error: 'Booking not found' });

      const r = rows[0];
      res.json({
        booking: {
          recordId:           r.record_id,
          rowNumber:          r.record_id,
          timestamp:          r.created_at,
          branch:             r.branch             || '',
          status:             r.booking_status     || '',
          date:               normDate(r.appointment_date),
          time:               r.appointment_time   || '',
          firstName:          r.first_name         || '',
          lastName:           r.last_name          || '',
          age:                r.age                ?? '',
          gender:             normalizeGender(r.gender),
          treatment:          r.treatment          || '',
          area:               r.area               || '',
          freebie:            r.freebie            || '',
          companionTreatment: r.companion_treatment || '',
          totalPrice:         parseFloat(r.total_price) ?? 0,
          paymentMode:        normalizePaymentMode(r.payment_mode),
          phone:              r.phone              || '',
          socialMedia:        r.social_media        || '',
          email:              r.email              || '',
          agent:              r.agent              || '',
          bookingDetails:     r.booking_details     || '',
          adInteracted:       r.ad_interacted       || '',
          companionFirstName: r.companion_first_name  || '',
          companionLastName:  r.companion_last_name   || '',
          companionAge:       r.companion_age         ?? '',
          companionGender:    normalizeGender(r.companion_gender),
          companionFreebie:   r.companion_freebie     || '',
          companionArea:      r.companion_area        || '',
          remarks:            r.remarks              || '',
          purchaseDetails:    r.purchase_details      || '',
          promo:              r.promo                 || '',
          companionPhone:     r.companion_phone       || '',
          promoHunterStatus:  r.promo_hunter_status   || '',
          cancelValidation:   r.cancel_validation     || false,
          underageValidation: r.underage_cancellation || false,
          underageStatus:     r.underage_status      || 'Approved',
          dbStatus:           r.db_status            || 'Approved',
          isOts:             r.is_ots             || false,
          isAdId:            r.is_ad_id           || false,
          isCompanion:       r.is_companion       || false,
          isHighPriority:    r.is_high_priority   || false,
          isMetaConversion:  r.is_meta_conversion || false,
          isPromoHunter:     r.is_promo_hunter    || false,
          doNotCall:         r.do_not_call        || false,
          isRescheduled:     r.is_rescheduled     || false,
          followUpDate:      normDate(r.follow_up_date) || null,
          bookingDate:       normDate(r.booking_date)   || null,
          bookingTime:       r.booking_time             || '',
        }
      });
    } catch (err) {
      console.error('Get booking by id error:', err);
      res.status(500).json({ error: 'Failed to fetch booking' });
    }
  }

  // ── updateBooking ──────────────────────────────────────────────────────────
  // :id is the record_id
  async updateBooking(req, res) {
    try {
      const recordId = req.params.id;
      const d        = cleanBookingInput(req.body || {});
      const user     = req.user;

      if (d.promo && d.promo.length > 200) {
        return res.status(400).json({ error: 'Promo must be 200 characters or fewer' });
      }
      for (const k of ['underageStatus', 'dbStatus']) {
        if (d[k] !== undefined && !VALIDATION_STATUSES.includes(d[k])) {
          return res.status(400).json({ error: `${k === 'dbStatus' ? 'Double Booking' : 'Underage'} Status must be one of ${VALIDATION_STATUSES.join(', ')}` });
        }
      }

      // Guard against client-side float drift on the price — store clean 2-decimal pesos.
      if (d.totalPrice !== undefined && d.totalPrice !== null && d.totalPrice !== '') {
        d.totalPrice = Math.round(Number(d.totalPrice) * 100) / 100;
      }

      const { rows: existing } = await pool.query(
        `SELECT * FROM bookings WHERE record_id = $1 AND record_status != 'DELETED'`,
        [recordId]
      );
      if (!existing.length) return res.status(404).json({ error: 'Booking not found' });

      const cur = existing[0];

      // Only a changed email is checked, so older bookings with a blank or odd email
      // can still be saved without touching it (same for the phone numbers below)
      if (d.email !== undefined && String(d.email ?? '').trim() !== String(cur.email ?? '').trim()) {
        const email = cleanEmail(d.email);
        if (email.error) return res.status(400).json({ error: email.error });
        d.email = email.value;
      }
      for (const [k, label] of PHONE_FIELDS) {
        const stored = k === 'phone' ? cur.phone : cur.companion_phone;
        if (d[k] === undefined || String(d[k] ?? '').trim() === String(stored ?? '').trim()) continue;
        const phone = parsePhone(d[k]);
        if (phone.error) return res.status(400).json({ error: `${label} ${phone.error}` });
        d[k] = phone.value;
      }

      // RBAC: agents cannot change status or agent assignment
      if (user?.role !== 'Admin') {
        if (d.status !== undefined && (d.status || '').toLowerCase() !== (cur.booking_status || '').toLowerCase()) {
          return res.status(403).json({ error: 'Agents cannot modify booking status', code: 'RESTRICTED_FIELDS' });
        }
        if (d.agent !== undefined && (d.agent || '').toLowerCase() !== (cur.agent || '').toLowerCase()) {
          return res.status(403).json({ error: 'Agents cannot modify agent assignment', code: 'RESTRICTED_FIELDS' });
        }
      }

      // Parse appointment date/time (accept YYYY-MM-DD + HH:MM, or keep existing)
      const newApptDate = d.date  || (cur.appointment_date ? new Date(cur.appointment_date).toISOString().split('T')[0] : null);
      const newApptTime = d.time  ? formatTime12h(d.time) : (cur.appointment_time || null);

      // Cancellation timestamp
      let cancellationTime = cur.cancellation_time;
      if (d.status && d.status.toLowerCase() === 'cancelled' && !cancellationTime) {
        cancellationTime = new Date();
      }

      // Normalized fields
      const emailNorm   = normalizeEmail(d.email || cur.email);
      const phoneNorm   = toPhoneNorm(d.phone || cur.phone);
      const socialNorm  = (d.socialMedia || cur.social_media || '').toLowerCase().trim();
      const fullName    = normValue(`${d.firstName || cur.first_name || ''} ${d.lastName || cur.last_name || ''}`);
      const companionFN = (d.companionFirstName || cur.companion_first_name || '').trim() &&
                          (d.companionLastName  || cur.companion_last_name  || '').trim()
        ? `${d.companionFirstName || cur.companion_first_name || ''} ${d.companionLastName || cur.companion_last_name || ''}`.toLowerCase().trim()
        : (cur.companion_full_name_norm || '');

      await pool.query(`
        UPDATE bookings SET
          branch             = $1,
          booking_status     = $2,
          appointment_date   = $3,
          appointment_time   = $4,
          cancellation_time  = $5,
          first_name         = $6,
          last_name          = $7,
          age                = $8,
          gender             = $9,
          treatment          = $10,
          area               = $11,
          freebie            = $12,
          companion_treatment= $13,
          total_price        = $14,
          payment_mode       = $15,
          phone              = $16,
          social_media       = $17,
          email              = $18,
          agent              = $19,
          booking_details    = $20,
          ad_interacted      = $21,
          companion_first_name  = $22,
          companion_last_name   = $23,
          companion_age         = $24,
          companion_gender      = $25,
          companion_freebie     = $26,
          companion_area        = $27,
          remarks            = $28,
          purchase_details   = $29,
          is_ots             = $30,
          is_ad_id           = $31,
          is_companion       = $32,
          is_high_priority   = $33,
          is_meta_conversion = $34,
          email_norm         = $35,
          phone_norm         = $36,
          social_norm        = $37,
          full_name_norm     = $38,
          companion_full_name_norm = $39,
          follow_up_date   = $40,
          booking_date     = $41,
          booking_time     = $42,
          do_not_call      = $43,
          is_rescheduled   = $44,
          is_promo_hunter  = $46,
          promo            = $47,
          companion_phone  = $48,
          underage_status  = $49,
          db_status        = $50
        WHERE record_id = $45
      `, [
        d.branch           || cur.branch,
        d.status           || cur.booking_status,
        newApptDate,
        newApptTime,
        cancellationTime,
        d.firstName        || cur.first_name,
        d.lastName         || cur.last_name,
        d.age              ?? cur.age,
        d.gender           || cur.gender,
        d.treatment        || cur.treatment,
        d.area             !== undefined ? (d.area || null) : cur.area,
        d.freebie          !== undefined ? (d.freebie || null) : cur.freebie,
        d.companionTreatment !== undefined ? (d.companionTreatment || null) : cur.companion_treatment,
        d.totalPrice       !== undefined ? d.totalPrice : cur.total_price,
        d.paymentMode      || cur.payment_mode,
        d.phone            || cur.phone,
        d.socialMedia      !== undefined ? (d.socialMedia || null) : cur.social_media,
        d.email            || cur.email,
        d.agent            || cur.agent,
        d.bookingDetails   !== undefined ? (d.bookingDetails || null) : cur.booking_details,
        d.adInteracted     !== undefined ? (d.adInteracted || null) : cur.ad_interacted,
        d.companionFirstName !== undefined ? (d.companionFirstName || null) : cur.companion_first_name,
        d.companionLastName  !== undefined ? (d.companionLastName  || null) : cur.companion_last_name,
        d.companionAge       !== undefined ? (d.companionAge       || null) : cur.companion_age,
        d.companionGender    !== undefined ? (d.companionGender    || null) : cur.companion_gender,
        d.companionFreebie   !== undefined ? (d.companionFreebie   || null) : cur.companion_freebie,
        d.companionArea      !== undefined ? (d.companionArea      || null) : cur.companion_area,
        d.remarks            !== undefined ? (d.remarks            || null) : cur.remarks,
        d.purchaseDetails    !== undefined ? (d.purchaseDetails    || null) : cur.purchase_details,
        d.isOts              !== undefined ? d.isOts              : cur.is_ots,
        d.isAdId             !== undefined ? d.isAdId             : cur.is_ad_id,
        d.isCompanion        !== undefined ? d.isCompanion        : cur.is_companion,
        d.isHighPriority     !== undefined ? d.isHighPriority     : cur.is_high_priority,
        d.isMetaConversion   !== undefined ? d.isMetaConversion   : cur.is_meta_conversion,
        emailNorm, phoneNorm, socialNorm, fullName, companionFN,
        d.followUpDate !== undefined ? (d.followUpDate || null) : cur.follow_up_date,
        d.bookingDate  !== undefined ? (d.bookingDate  || null) : cur.booking_date,
        d.bookingTime  !== undefined ? (d.bookingTime  || null) : cur.booking_time,
        d.doNotCall      !== undefined ? d.doNotCall      : cur.do_not_call,
        d.isRescheduled  !== undefined ? d.isRescheduled  : cur.is_rescheduled,
        recordId,
        d.isPromoHunter  !== undefined ? d.isPromoHunter  : cur.is_promo_hunter,
        d.promo          !== undefined ? (d.promo || null)          : cur.promo,
        d.companionPhone !== undefined ? (d.companionPhone || null) : cur.companion_phone,
        d.underageStatus ?? cur.underage_status,
        d.dbStatus       ?? cur.db_status
      ]);

      // Compute diff and log activity
      const nv = (incoming, current) => incoming !== undefined ? (incoming ?? '') : (current ?? '');
      const diffPairs = [
        ['booking_status',        d.status        || cur.booking_status,    cur.booking_status],
        ['branch',                d.branch        || cur.branch,            cur.branch],
        ['appointment_date',      newApptDate,                              normDate(cur.appointment_date)],
        ['appointment_time',      newApptTime,                              cur.appointment_time],
        ['first_name',            d.firstName     || cur.first_name,        cur.first_name],
        ['last_name',             d.lastName      || cur.last_name,         cur.last_name],
        ['age',                   String(d.age          !== undefined ? (d.age    ?? '') : (cur.age          ?? '')), String(cur.age          ?? '')],
        ['gender',                nv(d.gender,          cur.gender),                   cur.gender          ?? ''],
        ['email',                 nv(d.email,           cur.email),                    cur.email           ?? ''],
        ['phone',                 d.phone         || cur.phone,             cur.phone],
        ['social_media',          nv(d.socialMedia,     cur.social_media),             cur.social_media    ?? ''],
        ['treatment',             d.treatment     || cur.treatment,         cur.treatment],
        ['area',                  nv(d.area,            cur.area),                     cur.area            ?? ''],
        ['freebie',               nv(d.freebie,         cur.freebie),                  cur.freebie         ?? ''],
        ['total_price',           String(d.totalPrice   !== undefined ? d.totalPrice   : cur.total_price),  String(cur.total_price)],
        ['payment_mode',          d.paymentMode   || cur.payment_mode,      cur.payment_mode],
        ['agent',                 d.agent         || cur.agent,             cur.agent],
        ['booking_details',       nv(d.bookingDetails,  cur.booking_details),          cur.booking_details ?? ''],
        ['ad_interacted',         nv(d.adInteracted,    cur.ad_interacted),            cur.ad_interacted   ?? ''],
        ['companion_treatment',   nv(d.companionTreatment, cur.companion_treatment),   cur.companion_treatment ?? ''],
        ['companion_first_name',  nv(d.companionFirstName, cur.companion_first_name),  cur.companion_first_name ?? ''],
        ['companion_last_name',   nv(d.companionLastName,  cur.companion_last_name),   cur.companion_last_name  ?? ''],
        ['companion_age',         String(d.companionAge !== undefined ? (d.companionAge ?? '') : (cur.companion_age ?? '')), String(cur.companion_age ?? '')],
        ['companion_gender',      nv(d.companionGender, cur.companion_gender),         cur.companion_gender ?? ''],
        ['companion_freebie',     nv(d.companionFreebie,cur.companion_freebie),        cur.companion_freebie ?? ''],
        ['companion_area',        nv(d.companionArea,   cur.companion_area),           cur.companion_area  ?? ''],
        ['companion_phone',       nv(d.companionPhone,  cur.companion_phone),          cur.companion_phone ?? ''],
        ['promo',                 nv(d.promo,           cur.promo),                    cur.promo           ?? ''],
        ['underage_status',       d.underageStatus ?? cur.underage_status,                 cur.underage_status],
        ['db_status',             d.dbStatus       ?? cur.db_status,                       cur.db_status],
        ['remarks',               nv(d.remarks,         cur.remarks),                  cur.remarks         ?? ''],
        ['purchase_details',      nv(d.purchaseDetails, cur.purchase_details),         cur.purchase_details ?? ''],
        ['follow_up_date',        normDate(d.followUpDate !== undefined ? d.followUpDate : cur.follow_up_date), normDate(cur.follow_up_date)],
        ['booking_date',          normDate(d.bookingDate !== undefined ? d.bookingDate : cur.booking_date),    normDate(cur.booking_date)],
        ['booking_time',          nv(d.bookingTime,     cur.booking_time),             cur.booking_time    ?? ''],
        ['is_ots',                String(d.isOts            !== undefined ? d.isOts            : cur.is_ots),            String(cur.is_ots)],
        ['is_ad_id',              String(d.isAdId           !== undefined ? d.isAdId           : cur.is_ad_id),          String(cur.is_ad_id)],
        ['is_companion',          String(d.isCompanion      !== undefined ? d.isCompanion      : cur.is_companion),      String(cur.is_companion)],
        ['is_promo_hunter',       String(d.isPromoHunter    !== undefined ? d.isPromoHunter    : cur.is_promo_hunter),   String(cur.is_promo_hunter)],
        ['is_high_priority',      String(d.isHighPriority   !== undefined ? d.isHighPriority   : cur.is_high_priority),  String(cur.is_high_priority)],
        ['is_meta_conversion',    String(d.isMetaConversion !== undefined ? d.isMetaConversion : cur.is_meta_conversion), String(cur.is_meta_conversion)],
        ['do_not_call',           String(d.doNotCall     !== undefined ? d.doNotCall     : cur.do_not_call),     String(cur.do_not_call)],
        ['is_rescheduled',        String(d.isRescheduled !== undefined ? d.isRescheduled : cur.is_rescheduled),  String(cur.is_rescheduled)],
      ];
      const changes = {};
      for (const [field, nv, ov] of diffPairs) {
        if (String(nv ?? '') !== String(ov ?? '')) changes[field] = { from: ov, to: nv };
      }
      const logAction = changes.booking_status ? 'STATUS_CHANGED'
                      : Object.keys(changes).length > 0 ? 'UPDATED'
                      : null;
      if (logAction) await logActivity(recordId, user, logAction, changes);

      res.json({ success: true, message: 'Booking updated successfully', recordId, cancellationTime });
    } catch (err) {
      console.error('Update booking error:', err);
      res.status(500).json({ error: 'Failed to update booking', details: err.message });
    }
  }

  // ── updateValidation ───────────────────────────────────────────────────────
  // PATCH /bookings/:rowNumber/validation  (rowNumber is record_id)
  // Sets the tri-state Underage Status / Double Booking Status columns and the
  // Cancel Validation checkbox (checked = excluded from agent arrivals/arrival rate).
  async updateValidation(req, res) {
    try {
      if (req.user?.role !== 'Admin') {
        return res.status(403).json({ error: 'Only admins can set validation status' });
      }

      const recordId = req.params.rowNumber;
      const { underageStatus, dbStatus, cancelValidation } = req.body;
      const ALLOWED = ['Approved', 'Pending', 'Rejected'];

      const { rows: curRows } = await pool.query(
        `SELECT underage_status, db_status, cancel_validation FROM bookings WHERE record_id = $1 AND record_status != 'DELETED'`,
        [recordId]
      );
      if (!curRows.length) return res.status(404).json({ error: 'Booking not found' });
      const cur = curRows[0];

      // Build a partial update from whichever field(s) were supplied
      const sets = [], vals = [], changes = {};
      if (underageStatus !== undefined) {
        if (!ALLOWED.includes(underageStatus)) return res.status(400).json({ error: `underageStatus must be one of ${ALLOWED.join(', ')}` });
        vals.push(underageStatus); sets.push(`underage_status = $${vals.length}`);
        if (underageStatus !== cur.underage_status) changes.underage_status = { from: cur.underage_status, to: underageStatus };
      }
      if (dbStatus !== undefined) {
        if (!ALLOWED.includes(dbStatus)) return res.status(400).json({ error: `dbStatus must be one of ${ALLOWED.join(', ')}` });
        vals.push(dbStatus); sets.push(`db_status = $${vals.length}`);
        if (dbStatus !== cur.db_status) changes.db_status = { from: cur.db_status, to: dbStatus };
      }
      if (cancelValidation !== undefined) {
        const cv = cancelValidation === true;
        vals.push(cv); sets.push(`cancel_validation = $${vals.length}`);
        if (cv !== cur.cancel_validation) changes.cancel_validation = { from: cur.cancel_validation, to: cv };
      }
      if (!sets.length) return res.status(400).json({ error: 'Nothing to update: provide underageStatus, dbStatus and/or cancelValidation' });

      vals.push(recordId);
      const { rowCount } = await pool.query(
        `UPDATE bookings SET ${sets.join(', ')} WHERE record_id = $${vals.length}`,
        vals
      );

      if (!rowCount) return res.status(404).json({ error: 'Booking not found' });
      if (Object.keys(changes).length) await logActivity(recordId, req.user, 'UPDATED', changes);

      res.json({ success: true, recordId, underageStatus, dbStatus, cancelValidation });
    } catch (err) {
      console.error('updateValidation error:', err);
      res.status(500).json({ error: 'Failed to update validation status' });
    }
  }

  // ── updateFlags ────────────────────────────────────────────────────────────
  // PATCH /bookings/:id/flags — toggle the checkbox identifier columns
  async updateFlags(req, res) {
    try {
      const recordId = req.params.id;
      const FLAG_COLS = {
        isOts: 'is_ots', isCompanion: 'is_companion',
        isAdId: 'is_ad_id', isMetaConversion: 'is_meta_conversion',
      };
      const incoming = Object.entries(FLAG_COLS).filter(([k]) => req.body?.[k] !== undefined);
      if (!incoming.length) return res.status(400).json({ error: `Nothing to update: provide ${Object.keys(FLAG_COLS).join(', ')}` });

      const { rows: curRows } = await pool.query(
        `SELECT ${Object.values(FLAG_COLS).join(', ')} FROM bookings WHERE record_id = $1 AND record_status != 'DELETED'`,
        [recordId]
      );
      if (!curRows.length) return res.status(404).json({ error: 'Booking not found' });

      const sets = [], vals = [], changes = {}, applied = {};
      for (const [key, col] of incoming) {
        const v = req.body[key] === true;
        vals.push(v); sets.push(`${col} = $${vals.length}`);
        applied[key] = v;
        if (v !== curRows[0][col]) changes[col] = { from: curRows[0][col], to: v };
      }
      vals.push(recordId);
      await pool.query(`UPDATE bookings SET ${sets.join(', ')} WHERE record_id = $${vals.length}`, vals);
      if (Object.keys(changes).length) await logActivity(recordId, req.user, 'UPDATED', changes);

      res.json({ success: true, recordId, ...applied });
    } catch (err) {
      console.error('updateFlags error:', err);
      res.status(500).json({ error: 'Failed to update flags' });
    }
  }

  // ── deleteBooking ──────────────────────────────────────────────────────────
  // DELETE /bookings/:rowNumber  (rowNumber is record_id)
  async deleteBooking(req, res) {
    try {
      if (req.user?.role !== 'Admin') {
        return res.status(403).json({ error: 'Only admins can delete bookings' });
      }

      const recordId = req.params.rowNumber;

      const { rowCount } = await pool.query(
        `UPDATE bookings SET record_status = 'DELETED' WHERE record_id = $1 AND record_status != 'DELETED'`,
        [recordId]
      );

      if (!rowCount) return res.status(404).json({ error: 'Booking not found' });

      res.json({ success: true, message: 'Booking deleted successfully', recordId });
    } catch (err) {
      console.error('deleteBooking error:', err);
      res.status(500).json({ error: 'Failed to delete booking', details: err.message });
    }
  }

  // ── getDailyReports ────────────────────────────────────────────────────────
  async getDailyReports(req, res) {
    try {
      // Fetch all rows needed for the 7 report sections in one query.
      // Per-widget "refine" filters are applied per row in JS (see F.<key> below).
      const F = parseWidgetFilters(req.query);
      const { rows } = await pool.query(`
        SELECT branch, booking_status, appointment_date, created_at, booking_date, total_price,
               agent, cancellation_time, underage_cancellation, underage_status, db_status, follow_up_date,
               is_promo_hunter, treatment
        FROM bookings
        WHERE record_status != 'DELETED'
          AND (
            booking_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
            OR (created_at AT TIME ZONE 'Asia/Manila')::date = (NOW() AT TIME ZONE 'Asia/Manila')::date
            OR appointment_date = (NOW() AT TIME ZONE 'Asia/Manila')::date + 1
            OR (appointment_date > (NOW() AT TIME ZONE 'Asia/Manila')::date + 1 AND appointment_date <= (NOW() AT TIME ZONE 'Asia/Manila')::date + 7)
            OR (LOWER(booking_status) LIKE '%cancel%')
            OR (appointment_date = (NOW() AT TIME ZONE 'Asia/Manila')::date AND LOWER(booking_status) IN (
                'arrived & bought','arrived not potential','comeback & bought','promo hunter','scheduled','no show'
            ))
            OR (follow_up_date = (NOW() AT TIME ZONE 'Asia/Manila')::date)
          )
      `);

      const phFmt      = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' });
      const now        = Date.now();
      const todayStr      = phFmt.format(now);
      const tomorrowStr   = phFmt.format(now + 86400000);
      const next7EndStr   = phFmt.format(now + 7 * 86400000); // day+7 — end of "next 7 days" (e.g. next Mon when today is Mon)
      const next7StartStr = phFmt.format(now + 2 * 86400000); // day+2 — first day after tomorrow
      const ctx = { today: todayStr }; // shared by all per-widget date-preset checks
      const rpts = {
        otsBookings:             { total: 0, revenue: 0, count: 0, byBranch: {} },
        overallBookings:         { total: 0, revenue: 0, count: 0, byBranch: {} },
        bookedTomorrow:          { byBranch: {} },
        bookedNext7Days:         { byBranch: {} },
        cancellations:           { total: 0, revenue: 0, count: 0, byBranch: {} },
        overallBookingsTomorrow: { total: 0, revenue: 0, count: 0, byBranch: {} },
        arrivalsToday:           { count: 0, byBranch: {}, byStatus: { 'Arrived & bought': 0, 'Arrived not potential': 0 } },
        boughtToday:             { count: 0, revenue: 0, comebackCount: 0 },
        // Comeback & bought today — kept out of every other section, shown on its own
        comebackToday:           { count: 0, revenue: 0, byBranch: {} },
        noShowsToday:            0,
        promoHuntersToday:       0,
        followUpsDueToday:       0
      };

      const inc = (map, branch, revenue = 0) => {
        if (!map[branch]) map[branch] = { count: 0, revenue: 0 };
        map[branch].count++;
        map[branch].revenue += revenue;
      };

      for (const r of rows) {
        const branch  = r.branch || 'Unknown';
        const status  = (r.booking_status || '').toLowerCase().replace(/\s+/g, ' ').trim();
        // "Comeback & Bought" is excluded from every Daily Report section (#20) and
        // reported only in its own Comeback section.
        if (status === 'comeback & bought') {
          const apptC = r.appointment_date ? new Date(r.appointment_date).toISOString().split('T')[0] : null;
          if (apptC === todayStr && matchesWidgetFilter(r, F.comeback, ctx)) {
            const p = parseFloat(r.total_price) || 0;
            rpts.comebackToday.count++; rpts.comebackToday.revenue += p;
            rpts.boughtToday.comebackCount++;
            inc(rpts.comebackToday.byBranch, branch, p);
          }
          continue;
        }
        const apptStr    = r.appointment_date ? new Date(r.appointment_date).toISOString().split('T')[0] : null;
        const bookingStr = r.booking_date    ? new Date(r.booking_date).toISOString().split('T')[0]     : null;
        const price      = parseFloat(r.total_price) || 0;
        const created    = r.created_at ? new Date(r.created_at) : null;

        const createdToday = created && phFmt.format(created) === todayStr; // used only for cancellation fallback
        const bookedToday  = bookingStr === todayStr;                       // "OTS" = booked today (booking_date)
        // "Valid" = both tri-state validations Approved (Pending/Rejected are excluded from reports)
        const valid = (r.underage_status || 'Approved') === 'Approved' && (r.db_status || 'Approved') === 'Approved';
        const isToday    = apptStr === todayStr;
        const isTomorrow = apptStr === tomorrowStr;
        const isNext7    = apptStr != null && apptStr > todayStr    && apptStr <= next7EndStr; // day+1 .. day+7
        const isD7After  = apptStr != null && apptStr >= next7StartStr && apptStr <= next7EndStr; // day+2 .. day+7

        // Section 1: OTS
        if (bookedToday && isToday && matchesWidgetFilter(r, F.ots, ctx)) {
          rpts.otsBookings.count++; rpts.otsBookings.revenue += price; rpts.otsBookings.total++;
          inc(rpts.otsBookings.byBranch, branch, price);
        }

        // Section 2: Overall
        if (bookedToday && (isToday || isNext7) && matchesWidgetFilter(r, F.overall, ctx)) {
          rpts.overallBookings.count++; rpts.overallBookings.revenue += price; rpts.overallBookings.total++;
          inc(rpts.overallBookings.byBranch, branch, price);
        }

        // Section 3: Booked Tomorrow
        if (bookedToday && isTomorrow && status === 'scheduled' && matchesWidgetFilter(r, F['tomorrow'], ctx)) {
          inc(rpts.bookedTomorrow.byBranch, branch, price);
        }

        // Section 4: Booked Next 7 Days
        if (bookedToday && isD7After && status === 'scheduled' && matchesWidgetFilter(r, F['next7days'], ctx)) {
          inc(rpts.bookedNext7Days.byBranch, branch, price);
        }

        // Section 5: Cancellations — per Monday: Creation date is Today AND status colour = Cancelled,
        // where the Cancelled colour group also includes Promo Hunter.
        if ((status.includes('cancel') || r.is_promo_hunter) && createdToday && matchesWidgetFilter(r, F.cancellations, ctx)) {
          rpts.cancellations.count++; rpts.cancellations.revenue += price; rpts.cancellations.total++;
          inc(rpts.cancellations.byBranch, branch, price);
        }

        // Section 6: Tomorrow Summary (any creation date) — drives both the
        // "Overall Bookings Tomorrow" big number AND its per-branch chart, so they match.
        // Per formula #1: appt=Tomorrow, Scheduled, and both validations Approved.
        if (isTomorrow && status === 'scheduled' && valid && matchesWidgetFilter(r, F['overall-tomorrow'], ctx)) {
          rpts.overallBookingsTomorrow.count++;
          rpts.overallBookingsTomorrow.revenue += price;
          rpts.overallBookingsTomorrow.total++;
          inc(rpts.overallBookingsTomorrow.byBranch, branch, price);
        }

        // Section 7: Arrivals Today (exclude non-Approved underage status)
        if (isToday && r.underage_status === 'Approved' &&
            (status === 'arrived & bought' || status === 'arrived not potential') &&
            matchesWidgetFilter(r, F['arrivals-today'], ctx)) {
          rpts.arrivalsToday.count++;
          inc(rpts.arrivalsToday.byBranch, branch);
          const label = r.booking_status || '';
          rpts.arrivalsToday.byStatus[label] = (rpts.arrivalsToday.byStatus[label] || 0) + 1;
        }

        // Section 8: Bought Today — "Comeback & Bought" is excluded from the Daily Report (#20)
        if (isToday && r.underage_status === 'Approved' && status === 'arrived & bought') {
          rpts.boughtToday.count++;
          rpts.boughtToday.revenue += price;
        }

        // Section 9: No-shows today
        if (isToday && status === 'no show') rpts.noShowsToday++;

        // Section 10: Promo hunters today
        if (isToday && r.is_promo_hunter) rpts.promoHuntersToday++;

        // Section 11: Follow-ups due today
        const fuDate = r.follow_up_date ? String(r.follow_up_date).split('T')[0] : null;
        if (fuDate && fuDate === todayStr) rpts.followUpsDueToday++;
      }

      // Compute derived rates
      const schedulesToday = Object.values(rpts.arrivalsToday.byBranch).reduce((s, v) => s + v.count, 0) +
        Object.values(rpts.otsBookings.byBranch).reduce((s, v) => s + v.count, 0);
      const arrivalRateToday   = schedulesToday   > 0 ? +(rpts.arrivalsToday.count / schedulesToday   * 100).toFixed(1) : null;
      const conversionRateToday = rpts.arrivalsToday.count > 0 ? +(rpts.boughtToday.count / rpts.arrivalsToday.count * 100).toFixed(1) : null;

      res.json({ success: true, date: todayStr, reports: { ...rpts, arrivalRateToday, conversionRateToday } });
    } catch (err) {
      console.error('getDailyReports error:', err);
      res.status(500).json({ error: 'Failed to fetch daily reports' });
    }
  }

  // ── Detailed drill-down endpoints ─────────────────────────────────────────

  async getOTSBookings(req, res) {
    try {
      const wf = parseSingleFilter(req.query);
      const ctx = widgetCtx();
      const { rows } = await pool.query(`
        SELECT first_name, last_name, age, branch, appointment_date, appointment_time,
               treatment, total_price, booking_status, phone, email, agent, booking_date
        FROM bookings
        WHERE record_status != 'DELETED'
          AND booking_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
          AND appointment_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
          AND LOWER(booking_status) <> 'comeback & bought'
      `);
      res.json({ success: true, bookings: rows.filter(r => matchesWidgetFilter(r, wf, ctx)).map(mapDrilldown) });
    } catch (err) {
      console.error('getOTSBookings error:', err);
      res.status(500).json({ error: 'Failed to fetch OTS bookings' });
    }
  }

  async getOverallBookings(req, res) {
    try {
      const wf = parseSingleFilter(req.query);
      const ctx = widgetCtx();
      const { rows } = await pool.query(`
        SELECT first_name, last_name, age, branch, appointment_date, appointment_time,
               treatment, total_price, booking_status, phone, email, agent, booking_date
        FROM bookings
        WHERE record_status != 'DELETED'
          AND booking_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
          AND appointment_date >= (NOW() AT TIME ZONE 'Asia/Manila')::date
          AND appointment_date <= (NOW() AT TIME ZONE 'Asia/Manila')::date + 7
          AND LOWER(booking_status) <> 'comeback & bought'
      `);
      res.json({ success: true, bookings: rows.filter(r => matchesWidgetFilter(r, wf, ctx)).map(mapDrilldown) });
    } catch (err) {
      console.error('getOverallBookings error:', err);
      res.status(500).json({ error: 'Failed to fetch overall bookings' });
    }
  }

  async getTomorrowBookings(req, res) {
    try {
      const wf = parseSingleFilter(req.query);
      const ctx = widgetCtx();
      const { rows } = await pool.query(`
        SELECT first_name, last_name, age, branch, appointment_date, appointment_time,
               treatment, total_price, booking_status, phone, email, agent, booking_date
        FROM bookings
        WHERE record_status != 'DELETED'
          AND booking_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
          AND appointment_date = (NOW() AT TIME ZONE 'Asia/Manila')::date + 1
          AND LOWER(booking_status) = 'scheduled'
      `);
      res.json({ success: true, bookings: rows.filter(r => matchesWidgetFilter(r, wf, ctx)).map(mapDrilldown) });
    } catch (err) {
      console.error('getTomorrowBookings error:', err);
      res.status(500).json({ error: 'Failed to fetch tomorrow bookings' });
    }
  }

  async getNext7DaysBookings(req, res) {
    try {
      const wf = parseSingleFilter(req.query);
      const ctx = widgetCtx();
      const { rows } = await pool.query(`
        SELECT first_name, last_name, age, branch, appointment_date, appointment_time,
               treatment, total_price, booking_status, phone, email, agent, booking_date
        FROM bookings
        WHERE record_status != 'DELETED'
          AND booking_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
          AND appointment_date > (NOW() AT TIME ZONE 'Asia/Manila')::date + 1
          AND appointment_date <= (NOW() AT TIME ZONE 'Asia/Manila')::date + 7
          AND LOWER(booking_status) = 'scheduled'
      `);
      res.json({ success: true, bookings: rows.filter(r => matchesWidgetFilter(r, wf, ctx)).map(mapDrilldown) });
    } catch (err) {
      console.error('getNext7DaysBookings error:', err);
      res.status(500).json({ error: 'Failed to fetch next 7 days bookings' });
    }
  }

  async getCancellations(req, res) {
    try {
      const wf = parseSingleFilter(req.query);
      const ctx = widgetCtx();
      const { rows } = await pool.query(`
        SELECT first_name, last_name, age, branch, appointment_date, appointment_time,
               treatment, total_price, booking_status, phone, email, agent,
               booking_date, cancellation_time, created_at
        FROM bookings
        WHERE record_status != 'DELETED'
          AND (LOWER(booking_status) LIKE '%cancel%' OR is_promo_hunter)
          AND (created_at AT TIME ZONE 'Asia/Manila')::date = (NOW() AT TIME ZONE 'Asia/Manila')::date
      `);
      res.json({ success: true, bookings: rows.filter(r => matchesWidgetFilter(r, wf, ctx)).map(mapDrilldown) });
    } catch (err) {
      console.error('getCancellations error:', err);
      res.status(500).json({ error: 'Failed to fetch cancellations' });
    }
  }

  async getArrivalsToday(req, res) {
    try {
      const wf = parseSingleFilter(req.query);
      const ctx = widgetCtx();
      const { rows } = await pool.query(`
        SELECT first_name, last_name, age, branch, appointment_date, appointment_time,
               treatment, total_price, booking_status, phone, email, agent, booking_date
        FROM bookings
        WHERE record_status != 'DELETED'
          AND appointment_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
          AND LOWER(booking_status) IN ('arrived & bought','arrived not potential')
          AND underage_status = 'Approved'
      `);
      res.json({ success: true, bookings: rows.filter(r => matchesWidgetFilter(r, wf, ctx)).map(mapDrilldown) });
    } catch (err) {
      console.error('getArrivalsToday error:', err);
      res.status(500).json({ error: 'Failed to fetch arrivals today' });
    }
  }

  async getTomorrowSummary(req, res) {
    try {
      const wf = parseSingleFilter(req.query);
      const ctx = widgetCtx();
      const { rows } = await pool.query(`
        SELECT first_name, last_name, age, branch, appointment_date, appointment_time,
               treatment, total_price, booking_status, phone, email, agent, booking_date
        FROM bookings
        WHERE record_status != 'DELETED'
          AND appointment_date = (NOW() AT TIME ZONE 'Asia/Manila')::date + 1
          AND LOWER(booking_status) = 'scheduled'
          AND underage_status = 'Approved' AND db_status = 'Approved'
      `);
      res.json({ success: true, bookings: rows.filter(r => matchesWidgetFilter(r, wf, ctx)).map(mapDrilldown) });
    } catch (err) {
      console.error('getTomorrowSummary error:', err);
      res.status(500).json({ error: 'Failed to fetch tomorrow summary' });
    }
  }

  // ── getCCReport ────────────────────────────────────────────────────────────
  async getCCReport(req, res) {
    try {
      const F = parseWidgetFilters(req.query);   // Per-widget refine filters
      const [{ rows }, { rows: cancelRows }] = await Promise.all([
        pool.query(`
          SELECT branch, booking_status, appointment_date, created_at, booking_date, total_price,
                 payment_mode, agent, is_promo_hunter, treatment
          FROM bookings
          WHERE record_status != 'DELETED'
            AND appointment_date >= (NOW() AT TIME ZONE 'Asia/Manila')::date
            AND appointment_date <= (NOW() AT TIME ZONE 'Asia/Manila')::date + 7
        `),
        // Cancellation per Branch — Status = Cancelled or Promo Hunter, Booked on = Today.
        // Fetch rows (not grouped) so the widget's own refine filter can apply per row.
        pool.query(`
          SELECT branch, booking_status, appointment_date, booking_date, agent, total_price, treatment
          FROM bookings
          WHERE record_status != 'DELETED'
            AND (LOWER(booking_status) LIKE '%cancel%' OR is_promo_hunter)
            AND booking_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
        `),
      ]);

      const phFmt      = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' });
      const now        = Date.now();
      const todayStr    = phFmt.format(now);
      const ctx        = { today: todayStr }; // shared by all per-widget date-preset checks

      const cancellations = {};
      for (const c of cancelRows) {
        if (!matchesWidgetFilter(c, F.cancellations, ctx)) continue;
        const br = c.branch || 'Unknown';
        if (!cancellations[br]) cancellations[br] = { count: 0, revenue: 0 };
        cancellations[br].count++;
        cancellations[br].revenue += parseFloat(c.total_price) || 0;
      }

      const tomorrowStr = phFmt.format(now + 86400000);
      // "In the next 7 days" = tomorrow .. today+7 (7 days). The "Next 7 days" widget also
      // excludes today & tomorrow, so it spans day+2 .. day+7.
      const next7EndStr = phFmt.format(now + 7 * 86400000);

      const schedToday = {}, arrToday = {}, schedTomorrow = {}, next7 = {}, otsMap = {};
      // "Comeback & bought" = returning clients who bought again. Team rule: they are
      // not new bookings, so they never count toward Overall / OTS / Additional — they
      // get their own column and chart instead.
      const comebackToday = {};
      // Simple-view daily summary: per-branch status breakdown for today (unfiltered —
      // it is the plain snapshot the team shares, matching the printed report)
      const daily = {};
      const dailyRow = (br) => daily[br] || (daily[br] = {
        overall: 0, ots: 0, additional: 0, comeback: 0,
        arrivedBought: 0, arrivedNotPotential: 0, inTreatment: 0,
        cancelled: 0, noShow: 0, promoHunter: 0, upcoming: 0,
      });
      const payModesTomorrow = { Cash: 0, Debit: 0, Credit: 0 };
      const payModeRevTomorrow = { Cash: 0, Debit: 0, Credit: 0 };
      const arrStatusMap = {};
      let otsT = 0, otsAddit = 0, otsRev = 0, additRev = 0;
      let arrOTS = 0, arrAddit = 0;
      let schedTomOTS = 0, schedTomAddit = 0;
      let otsNext7 = 0, additNext7 = 0;
      let boughtTodayCount = 0, boughtTodayRevenue = 0, promoHuntersToday = 0;
      let schedTodayRoster = 0; // everyone expected today (excl. cancelled) — arrival-rate denominator

      const inc = (map, branch, rev = 0) => {
        if (!map[branch]) map[branch] = { count: 0, revenue: 0 };
        map[branch].count++;
        map[branch].revenue += rev;
      };

      for (const r of rows) {
        const branch  = r.branch || 'Unknown';
        const status  = (r.booking_status || '').toLowerCase().replace(/\s+/g, ' ').trim();
        const apptStr    = r.appointment_date ? new Date(r.appointment_date).toISOString().split('T')[0] : null;
        const bookingStr = r.booking_date    ? new Date(r.booking_date).toISOString().split('T')[0]     : null;
        const price      = parseFloat(r.total_price) || 0;
        const pm         = (r.payment_mode || '').trim();

        // "OTS" = booked today (booking_date column), regardless of the DB insertion time.
        const bookedToday = bookingStr === todayStr;
        const cancelled   = status.includes('cancel');
        const isArrived   = status === 'arrived & bought' || status === 'arrived not potential';
        // Monday filters these widgets by "Status colour is Scheduled" = the literal Scheduled
        // status only (Promo Hunter has its own colour — verified against Monday's counts).
        const isScheduled = status === 'scheduled';

        if (!apptStr) continue;
        const isToday    = apptStr === todayStr;
        const isTomorrow = apptStr === tomorrowStr;
        const inNext7    = apptStr > tomorrowStr && apptStr <= next7EndStr; // day+2 .. day+7

        // Roster for the arrival-rate denominator (everyone still expected today, excl. cancelled)
        const isComeback = status === 'comeback & bought';
        if (!cancelled && !isComeback && isToday) schedTodayRoster++;

        // Simple-view daily summary — every booking scheduled for today, split by outcome
        if (isToday && isComeback) {
          dailyRow(branch).comeback++;
        } else if (isToday) {
          const d = dailyRow(branch);
          d.overall++;
          if (bookedToday) d.ots++; else d.additional++;
          if (status === 'arrived & bought') d.arrivedBought++;
          else if (status === 'arrived not potential') d.arrivedNotPotential++;
          else if (status.includes('treatment')) d.inTreatment++;
          else if (cancelled) d.cancelled++;
          else if (status === 'no show') d.noShow++;
          else if (status === 'promo hunter' || r.is_promo_hunter) d.promoHunter++;
          else d.upcoming++;
        }

        // Total OTS — Booked on = Today AND appointment in the next 7 days (today .. day+7),
        // ANY status EXCEPT "Comeback & Bought" (team follow-up: those are not real OTS bookings).
        if (bookedToday && apptStr >= todayStr && apptStr <= next7EndStr &&
            status !== 'comeback & bought' && matchesWidgetFilter(r, F.ots, ctx)) {
          inc(otsMap, branch, price);
        }

        // Schedules today — EVERY booking scheduled for today, regardless of status
        // (Monday's widget has a single condition: Booking Schedule = Today; it counts
        // Cancelled / Promo Hunter / Arrived / etc. alike). Booked-on splits OTS vs Additional.
        if (isToday && isComeback && matchesWidgetFilter(r, F.comeback, ctx)) {
          inc(comebackToday, branch, price);
        }
        if (isToday && !isComeback && matchesWidgetFilter(r, F.today, ctx)) {
          inc(schedToday, branch, price);
          if (bookedToday) { otsT++; otsRev += price; }
          else             { otsAddit++; additRev += price; }
        }

        // Arrivals today (base query already excludes non-Approved underage/DB status)
        if (isArrived && isToday && matchesWidgetFilter(r, F.arrivals, ctx)) {
          inc(arrToday, branch);
          const label = r.booking_status || '';
          arrStatusMap[label] = (arrStatusMap[label] || 0) + 1;
          if (bookedToday) arrOTS++; else arrAddit++;
        }

        // Bought today — new clients only; comeback purchases are reported separately
        if (isToday && status === 'arrived & bought') {
          boughtTodayCount++;
          boughtTodayRevenue += price;
        }

        // Promo hunters today
        if (isToday && r.is_promo_hunter) promoHuntersToday++;

        // Schedules tomorrow (Status color = Scheduled → Scheduled + Promo Hunter)
        if (isTomorrow && isScheduled && matchesWidgetFilter(r, F.tomorrow, ctx)) {
          inc(schedTomorrow, branch, price);
          if (bookedToday) { schedTomOTS++; }
          else              schedTomAddit++;
        }

        // Modes of Payment for Tomorrow (own widget filter — decoupled from the Tomorrow schedule widget)
        if (isTomorrow && isScheduled && matchesWidgetFilter(r, F.payment, ctx)) {
          const mk = pm.toLowerCase().includes('cash') ? 'Cash'
                   : pm.toLowerCase().includes('debit') ? 'Debit'
                   : pm.toLowerCase().includes('credit') ? 'Credit' : null;
          if (mk) { payModesTomorrow[mk]++; payModeRevTomorrow[mk] += price; }
        }

        // Next 7 days (day+2 .. day+7, Status color = Scheduled → Scheduled + Promo Hunter)
        if (inNext7 && isScheduled && matchesWidgetFilter(r, F.next7, ctx)) {
          inc(next7, branch, price);
          if (bookedToday) { otsNext7++; }
          else              additNext7++;
        }
      }

      const sumCount = map => Object.values(map).reduce((s, b) => s + b.count, 0);
      const sumRev   = map => +Object.values(map).reduce((s, b) => s + b.revenue, 0).toFixed(2);

      const schedTodayTotal   = sumCount(schedToday);
      const arrTodayTotal     = sumCount(arrToday);
      // Arrival rate = arrived / everyone expected today (roster), not / still-scheduled
      const arrivalRateToday   = schedTodayRoster  > 0 ? +(arrTodayTotal     / schedTodayRoster  * 100).toFixed(1) : 0;
      const conversionRateToday = arrTodayTotal    > 0 ? +(boughtTodayCount  / arrTodayTotal     * 100).toFixed(1) : 0;

      return res.json({
        success: true,
        generatedAt: new Date().toISOString(),
        data: {
          totalSchedulesToday:    { ots: otsT, additional: otsAddit, otsRevenue: otsRev, additionalRevenue: additRev, byBranch: schedToday, total: schedTodayTotal },
          totalArrivalsToday:     { otsArrivals: arrOTS, additionalArrivals: arrAddit, byBranch: arrToday, total: arrTodayTotal, byStatus: arrStatusMap },
          totalSchedulesTomorrow: { otsTomorrow: schedTomOTS, additionalTomorrow: schedTomAddit, byBranch: schedTomorrow, total: sumCount(schedTomorrow), potentialRevenue: sumRev(schedTomorrow) },
          paymentModesTomorrow: payModesTomorrow,
          paymentModeRevenueTomorrow: payModeRevTomorrow,
          totalSchedulesNext7:    { otsNext7, additionalNext7: additNext7, byBranch: next7, total: sumCount(next7) },
          totalOTS:               { byBranch: otsMap, total: sumCount(otsMap) },
          cancellationsToday:     { byBranch: cancellations, total: sumCount(cancellations) },
          comebackToday:          { byBranch: comebackToday, total: sumCount(comebackToday), revenue: sumRev(comebackToday) },
          dailySummary: {
            byBranch: daily,
            totals: Object.values(daily).reduce((t, d) => {
              for (const k of Object.keys(d)) t[k] = (t[k] || 0) + d[k];
              return t;
            }, {}),
          },
          performance: {
            boughtToday:          { count: boughtTodayCount, revenue: +boughtTodayRevenue.toFixed(2) },
            arrivalRateToday,
            conversionRateToday,
            promoHuntersToday
          }
        }
      });
    } catch (err) {
      console.error('getCCReport error:', err);
      res.status(500).json({ error: 'Failed to generate CC report' });
    }
  }

  // ── getCCReportDrilldown ───────────────────────────────────────────────────
  async getCCReportDrilldown(req, res) {
    try {
      const { section } = req.query;
      const validSections = ['schedules-today','arrivals','schedules-tomorrow','payment-tomorrow','next7days','ots','cancellations','comeback-today'];
      if (!validSections.includes(section)) {
        return res.status(400).json({ error: 'Invalid section. Must be one of: ' + validSections.join(', ') });
      }

      const SELECT = `
        SELECT first_name, last_name, age, branch, appointment_date, appointment_time,
               treatment, total_price, booking_status, phone, email, agent, payment_mode,
               booking_date, created_at
        FROM bookings`;
      const phToday = `(NOW() AT TIME ZONE 'Asia/Manila')::date`;
      // The clicked widget's own refine filter (JSON), applied to the rows in JS.
      let widgetFilter = null;
      try { widgetFilter = req.query.filter ? JSON.parse(req.query.filter) : null; } catch { widgetFilter = null; }
      const ctx = { today: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(Date.now()) };
      const apply = (rows) => rows.filter(r => matchesWidgetFilter(r, widgetFilter, ctx));

      // Cancellations are independent of the appointment window and of validation status.
      if (section === 'cancellations') {
        const { rows } = await pool.query(
          `${SELECT} WHERE record_status != 'DELETED' AND (LOWER(booking_status) LIKE '%cancel%' OR is_promo_hunter) AND booking_date = ${phToday}`
        );
        return res.json({ success: true, bookings: apply(rows).map(r => ({ ...mapDrilldown(r), paymentMode: normalizePaymentMode(r.payment_mode) })) });
      }

      let SQL = `${SELECT} WHERE record_status != 'DELETED'`;

      if (section === 'schedules-today') {
        // Every booking scheduled for today except Comeback & bought — mirrors the widget total.
        SQL += ` AND appointment_date = ${phToday} AND LOWER(booking_status) <> 'comeback & bought'`;
      } else if (section === 'comeback-today') {
        SQL += ` AND appointment_date = ${phToday} AND LOWER(booking_status) = 'comeback & bought'`;
      } else if (section === 'arrivals') {
        SQL += ` AND appointment_date = ${phToday} AND LOWER(booking_status) IN ('arrived & bought','arrived not potential')`;
      } else if (section === 'schedules-tomorrow' || section === 'payment-tomorrow') {
        SQL += ` AND appointment_date = ${phToday} + 1 AND LOWER(booking_status) = 'scheduled'`;
      } else if (section === 'next7days') {
        // day+2 .. day+7 (excludes today & tomorrow), Scheduled only — matches the widget.
        SQL += ` AND appointment_date > ${phToday} + 1 AND appointment_date <= ${phToday} + 7 AND LOWER(booking_status) = 'scheduled'`;
      } else if (section === 'ots') {
        // Total OTS = booked today (booking_date), appt within today .. day+7, ANY status
        // EXCEPT "Comeback & Bought" (team follow-up #1/#6).
        SQL += ` AND booking_date = ${phToday} AND appointment_date >= ${phToday} AND appointment_date <= ${phToday} + 7 AND LOWER(booking_status) <> 'comeback & bought'`;
      }

      const { rows } = await pool.query(SQL);
      res.json({ success: true, bookings: apply(rows).map(r => ({ ...mapDrilldown(r), paymentMode: normalizePaymentMode(r.payment_mode) })) });
    } catch (err) {
      console.error('getCCReportDrilldown error:', err);
      res.status(500).json({ error: 'Failed to fetch drill-down bookings' });
    }
  }

  // ── getFilterOptions ───────────────────────────────────────────────────────
  // GET /api/bookings/filter-options — distinct branch / status / agent values that
  // actually exist in the data, so the per-widget filters reflect real data (config
  // lists can drift, e.g. agents). Case-insensitively de-duplicated, first spelling wins.
  async getFilterOptions(req, res) {
    try {
      const { rows } = await pool.query(`
        SELECT
          COALESCE((SELECT array_agg(DISTINCT branch)         FROM bookings WHERE record_status <> 'DELETED' AND NULLIF(TRIM(branch), '')         IS NOT NULL), '{}') AS branches,
          COALESCE((SELECT array_agg(DISTINCT booking_status) FROM bookings WHERE record_status <> 'DELETED' AND NULLIF(TRIM(booking_status), '') IS NOT NULL), '{}') AS statuses,
          COALESCE((SELECT array_agg(DISTINCT agent)          FROM bookings WHERE record_status <> 'DELETED' AND NULLIF(TRIM(agent), '')          IS NOT NULL), '{}') AS agents,
          COALESCE((SELECT array_agg(DISTINCT treatment)      FROM bookings WHERE record_status <> 'DELETED' AND NULLIF(TRIM(treatment), '')      IS NOT NULL), '{}') AS treatments,
          COALESCE((SELECT array_agg(DISTINCT promo)          FROM bookings WHERE record_status <> 'DELETED' AND NULLIF(TRIM(promo), '')          IS NOT NULL), '{}') AS promos
      `);
      const dedupe = (arr) => {
        const seen = new Set(), out = [];
        for (const v of (arr || [])) {
          const k = String(v).trim().toLowerCase();
          if (k && !seen.has(k)) { seen.add(k); out.push(String(v).trim()); }
        }
        return out.sort((a, b) => a.localeCompare(b));
      };
      res.json({
        success: true,
        options: {
          branches: dedupe(rows[0].branches),
          statuses: dedupe(rows[0].statuses),
          agents:   dedupe(rows[0].agents),
          treatments: dedupe(rows[0].treatments),
          promos:   dedupe(rows[0].promos),
        },
      });
    } catch (err) {
      console.error('getFilterOptions error:', err);
      res.status(500).json({ error: 'Failed to fetch filter options' });
    }
  }

  // ── exportBookings ─────────────────────────────────────────────────────────
  // GET /api/bookings/export  — same filters as getOldBookings. ?format=xlsx returns an
  // Excel file (long Ad IDs and phone numbers stay exact); without it, a plain CSV
  async exportBookings(req, res) {
    try {
      const { where: WHERE, params } = buildListWhere(req.query);

      const { rows } = await pool.query(`
        SELECT record_id, created_at, branch, booking_status, booking_date, booking_time,
               appointment_date, appointment_time,
               first_name, last_name, age, gender, phone, email, social_media, treatment, area, freebie,
               total_price, payment_mode, agent, ad_interacted, booking_details, remarks, purchase_details,
               companion_first_name, companion_last_name, companion_age, companion_gender,
               companion_freebie, companion_treatment, companion_phone, promo, is_ots, is_ad_id, is_companion, is_high_priority, is_meta_conversion,
               promo_hunter_status, follow_up_date
        FROM bookings ${WHERE}
        ORDER BY appointment_date DESC NULLS LAST, created_at DESC
      `, params);

      const dateStr = new Date().toISOString().slice(0, 10);
      if (req.query.format === 'xlsx') {
        const file = await bookingsWorkbook(rows, EXPORT_COLS);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="bookings-${dateStr}.xlsx"`);
        return res.send(file);
      }

      const escCsv = v => {
        if (v === null || v === undefined) return '';
        const s = String(v);
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };

      const header = EXPORT_COLS.map(([h]) => h).join(',');
      const lines  = rows.map(r => EXPORT_COLS.map(([, k]) => escCsv(r[k])).join(','));
      const csv    = [header, ...lines].join('\r\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="bookings-${dateStr}.csv"`);
      res.send('﻿' + csv); // BOM for Excel UTF-8 compatibility
    } catch (err) {
      sendError(res, err, 'Export bookings error', 'Failed to export bookings');
    }
  }

  // ── bulkUpdateStatus ───────────────────────────────────────────────────────
  // POST /api/bookings/bulk-status
  // Body: { recordIds: ['BK-...'], status: 'Arrived & Bought' }
  async bulkUpdateStatus(req, res) {
    try {
      const { recordIds, status, followUpDate } = req.body;

      if (!Array.isArray(recordIds) || recordIds.length === 0) {
        return res.status(400).json({ error: 'recordIds must be a non-empty array' });
      }
      if (recordIds.length > MAX_BULK) {
        return res.status(400).json({ error: `Cannot bulk-update more than ${MAX_BULK} bookings at once` });
      }

      // Agents can only set their own bookings to limited statuses
      const agentAllowedStatuses = new Set([
        'arrived & bought', 'arrived not potential', 'scheduled', 'cancelled', 'comeback'
      ]);
      if (req.user?.role !== 'Admin') {
        if (status && !agentAllowedStatuses.has(status.toLowerCase())) {
          return res.status(403).json({ error: 'Agents cannot set this status in bulk' });
        }
      }

      const setClauses = [];
      const params     = [];
      let   idx        = 1;

      if (status) {
        let cancellationClause = '';
        if (status.toLowerCase() === 'cancelled') {
          cancellationClause = `, cancellation_time = CASE WHEN cancellation_time IS NULL THEN NOW() ELSE cancellation_time END`;
        }
        setClauses.push(`booking_status = $${idx++}${cancellationClause}`);
        params.push(status);
      }
      if (followUpDate !== undefined) {
        setClauses.push(`follow_up_date = $${idx++}`);
        params.push(followUpDate || null);
      }
      if (setClauses.length === 0) {
        return res.status(400).json({ error: 'No fields to update' });
      }

      setClauses.push(`updated_at = NOW()`);
      params.push(recordIds);
      const { rowCount } = await pool.query(
        `UPDATE bookings SET ${setClauses.join(', ')}
         WHERE record_id = ANY($${idx}::text[]) AND record_status != 'DELETED'`,
        params
      );

      if (rowCount > 0) {
        const logChanges = {};
        if (status)        logChanges.booking_status = { to: status };
        if (followUpDate !== undefined) logChanges.follow_up_date = { to: followUpDate || null };
        const logParams = recordIds.flatMap(rid => [
          rid,
          req.user?.userId || null,
          req.user?.name   || req.user?.email || 'System',
          'BULK_STATUS',
          JSON.stringify(logChanges)
        ]);
        await pool.query(
          `INSERT INTO booking_activity_log (booking_id, user_id, user_name, action, changes) VALUES ${recordIds.map((_, i) => `($${i*5+1},$${i*5+2},$${i*5+3},$${i*5+4},$${i*5+5})`).join(',')}`,
          logParams
        ).catch(e => console.error('Bulk activity log failed:', e.message));
      }

      res.json({ success: true, updated: rowCount, message: `${rowCount} booking(s) updated` });
    } catch (err) {
      console.error('Bulk update error:', err);
      res.status(500).json({ error: 'Failed to bulk update bookings' });
    }
  }

  // ── getMatchingIds ─────────────────────────────────────────────────────────
  // GET /api/bookings/ids — record ids of every booking matching the current
  // filters (same params as the list), for "select all matching".
  async getMatchingIds(req, res) {
    try {
      const { where, params } = buildListWhere(req.query);
      const { rows } = await pool.query(
        `SELECT record_id FROM bookings ${where} ORDER BY appointment_date DESC NULLS LAST, created_at DESC LIMIT ${MAX_BULK + 1}`, params
      );
      res.json({ success: true, ids: rows.slice(0, MAX_BULK).map(r => r.record_id), limit: MAX_BULK, truncated: rows.length > MAX_BULK });
    } catch (err) {
      sendError(res, err, 'getMatchingIds error', 'Failed to select bookings');
    }
  }

  // ── bulkEdit ───────────────────────────────────────────────────────────────
  // POST /api/bookings/bulk-edit   Body: { recordIds: [...], fields: { <field>: value } }
  // Applies the same change to every listed booking (Admin only), like editing a
  // cell on Monday with several rows ticked.
  async bulkEdit(req, res) {
    if (req.user?.role !== 'Admin') {
      return res.status(403).json({ error: 'Only admins can bulk-edit bookings' });
    }
    const { recordIds, fields } = req.body || {};
    if (!Array.isArray(recordIds) || recordIds.length === 0) {
      return res.status(400).json({ error: 'recordIds must be a non-empty array' });
    }
    if (recordIds.length > MAX_BULK) {
      return res.status(400).json({ error: `Cannot bulk-edit more than ${MAX_BULK} bookings at once` });
    }
    if (!fields || typeof fields !== 'object') {
      return res.status(400).json({ error: 'fields must be an object' });
    }

    const updates = [];  // [column, value]
    for (const [key, raw] of Object.entries(fields)) {
      const def = Object.hasOwn(BULK_FIELDS, key) ? BULK_FIELDS[key] : null;
      if (!def) return res.status(400).json({ error: `${key} cannot be edited in bulk` });
      if (def.single && recordIds.length > 1) {
        return res.status(400).json({ error: `${def.label} identifies one customer, so it can only be edited one booking at a time` });
      }
      const { error, value } = parseBulkValue(def, raw);
      if (error) return res.status(400).json({ error: `${def.label}: ${error}` });
      updates.push([def.col, value]);
    }
    if (!updates.length) return res.status(400).json({ error: 'No fields to update' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cols = updates.map(([c]) => c);
      const { rows: before } = await client.query(
        `SELECT record_id, ${cols.map(c => `${c}::text AS ${c}`).join(', ')} FROM bookings
         WHERE record_id = ANY($1::text[]) AND record_status != 'DELETED' FOR UPDATE`,
        [recordIds]
      );

      const params = updates.map(([, v]) => v);
      const sets = cols.map((c, i) => `${c} = $${i + 1}`);
      const status = updates.find(([c]) => c === 'booking_status')?.[1];
      if (status && status.toLowerCase().includes('cancel')) {
        sets.push('cancellation_time = COALESCE(cancellation_time, NOW())');
      }
      params.push(before.map(r => r.record_id));
      const { rows: after } = await client.query(
        `UPDATE bookings SET ${sets.join(', ')}, updated_at = NOW() WHERE record_id = ANY($${params.length}::text[])
         RETURNING record_id, first_name, last_name, companion_first_name, companion_last_name, email, phone, social_media,
                   ${cols.map(c => `${c}::text AS new_${c}`).join(', ')}`,
        params
      );

      // Keep the matching keys in step when a name/contact cell was edited
      if (cols.some(c => IDENTITY_COLS.has(c)) && after.length === 1) {
        const r = after[0];
        const companion = r.companion_first_name && r.companion_last_name ? normValue(`${r.companion_first_name} ${r.companion_last_name}`) : '';
        await client.query(
          `UPDATE bookings SET full_name_norm = $1, companion_full_name_norm = $2, email_norm = $3, phone_norm = $4, social_norm = $5 WHERE record_id = $6`,
          [normValue(`${r.first_name || ''} ${r.last_name || ''}`), companion, normalizeEmail(r.email),
           toPhoneNorm(r.phone), normValue(r.social_media), r.record_id]
        );
      }

      // One log entry per booking that really changed, with its own previous value
      const newById = new Map(after.map(r => [r.record_id, r]));
      const logs = [];
      for (const old of before) {
        const now = newById.get(old.record_id);
        const changes = {};
        for (const c of cols) if ((old[c] ?? '') !== (now[`new_${c}`] ?? '')) changes[c] = { from: old[c], to: now[`new_${c}`] };
        if (Object.keys(changes).length) logs.push([old.record_id, JSON.stringify(changes)]);
      }
      if (logs.length) {
        // A history row that can't be saved must not undo the edit itself
        await client.query('SAVEPOINT history');
        await client.query(
          `INSERT INTO booking_activity_log (booking_id, user_id, user_name, action, changes)
           SELECT b, $3::uuid, $4, $5, c::jsonb FROM UNNEST($1::text[], $2::text[]) AS t(b, c)`,
          [logs.map(l => l[0]), logs.map(l => l[1]), req.user?.userId || null,
           req.user?.name || req.user?.email || 'System', recordIds.length > 1 ? 'BULK_EDIT' : 'UPDATED']
        ).catch(async (e) => {
          console.error('Bulk edit history not saved:', e.message);
          await client.query('ROLLBACK TO SAVEPOINT history');
        });
      }
      await client.query('COMMIT');
      res.json({ success: true, updated: after.length, changed: logs.length, message: `${after.length} booking(s) updated` });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Bulk edit error:', err);
      res.status(500).json({ error: 'Failed to bulk edit bookings' });
    } finally {
      client.release();
    }
  }

  // ── bulkDelete ─────────────────────────────────────────────────────────────
  // POST /api/bookings/bulk-delete   Body: { recordIds: ['BK-...'] }  (Admin only, soft-delete)
  async bulkDelete(req, res) {
    try {
      if (req.user?.role !== 'Admin') {
        return res.status(403).json({ error: 'Only admins can delete bookings' });
      }
      const { recordIds } = req.body;
      if (!Array.isArray(recordIds) || recordIds.length === 0) {
        return res.status(400).json({ error: 'recordIds must be a non-empty array' });
      }
      if (recordIds.length > 200) {
        return res.status(400).json({ error: 'Cannot delete more than 200 bookings at once' });
      }
      const { rowCount } = await pool.query(
        `UPDATE bookings SET record_status = 'DELETED' WHERE record_id = ANY($1::text[]) AND record_status != 'DELETED'`,
        [recordIds]
      );
      res.json({ success: true, deleted: rowCount, message: `${rowCount} booking(s) deleted` });
    } catch (err) {
      console.error('Bulk delete error:', err);
      res.status(500).json({ error: 'Failed to delete bookings' });
    }
  }

  // ── getCustomerHistory ─────────────────────────────────────────────────────
  // GET /api/bookings/customer?query=<phone|email|name>
  async getCustomerHistory(req, res) {
    try {
      const query = (req.query.query || '').trim();
      if (!query || query.length < 3) {
        return res.status(400).json({ error: 'Query must be at least 3 characters' });
      }

      const conds  = ["record_status != 'DELETED'", `(
            TRIM(phone) = $1
            OR phone_norm = ANY($4::text[])
            OR LOWER(TRIM(COALESCE(email,''))) = $2
            OR LOWER(TRIM(COALESCE(social_media,''))) = $2
            OR ${FULL_NAME} LIKE $3
            OR full_name_norm LIKE $3
          )`];
      const params = [query, normValue(query), likeValue(query), phoneKeys(query)];
      pushColumnFilters(conds, params, 5, req.query.cf);

      const { rows } = await pool.query(`
        SELECT record_id, created_at, branch, booking_status, appointment_date, appointment_time,
               first_name, last_name, age, gender, phone, email, social_media, treatment, area, freebie,
               total_price, payment_mode, agent, booking_details, remarks, purchase_details,
               companion_first_name, companion_last_name,
               promo_hunter_status, match_reason, is_ots, is_high_priority, is_meta_conversion, is_promo_hunter,
               do_not_call, is_rescheduled, follow_up_date
        FROM bookings
        WHERE ${conds.join(' AND ')}
        ORDER BY appointment_date DESC NULLS LAST, created_at DESC
        LIMIT 500
      `, params);

      if (!rows.length) {
        return res.json({ success: true, customer: null, bookings: [] });
      }

      const latest    = rows[0];
      const allPrices = rows.map(r => parseFloat(r.total_price) || 0);
      const SOLD      = new Set(['arrived & bought', 'comeback & bought', 'arrived not potential']);
      const soldRows  = rows.filter(r => SOLD.has((r.booking_status || '').toLowerCase()));

      const summary = {
        name:          `${latest.first_name || ''} ${latest.last_name || ''}`.trim(),
        phone:         latest.phone         || '',
        email:         latest.email         || '',
        socialMedia:   latest.social_media  || '',
        gender:        latest.gender        || '',
        totalBookings: rows.length,
        totalSpend:    +soldRows.reduce((s, r) => s + (parseFloat(r.total_price) || 0), 0).toFixed(2),
        avgSpend:      soldRows.length > 0 ? +(soldRows.reduce((s, r) => s + (parseFloat(r.total_price) || 0), 0) / soldRows.length).toFixed(2) : 0,
        completedBookings: soldRows.length,
        firstVisit:    rows[rows.length - 1]?.appointment_date || null,
        lastVisit:     rows[0]?.appointment_date || null,
        isRepeat:      rows.length > 1,
        branches:      [...new Set(rows.map(r => r.branch).filter(Boolean))],
      };

      const bookingList = rows.map(r => ({
        recordId:       r.record_id,
        date:           normDate(r.appointment_date),
        time:           r.appointment_time || '',
        branch:         r.branch           || '',
        status:         r.booking_status   || '',
        treatment:      r.treatment        || '',
        area:           r.area             || '',
        totalPrice:     parseFloat(r.total_price) ?? 0,
        paymentMode:    normalizePaymentMode(r.payment_mode),
        agent:          r.agent            || '',
        remarks:        r.remarks          || '',
        purchaseDetails: r.purchase_details || '',
        followUpDate:   normDate(r.follow_up_date) || null,
        isOts:             r.is_ots             || false,
        isHighPriority:    r.is_high_priority   || false,
        isMetaConversion:  r.is_meta_conversion || false,
        isPromoHunter:     r.is_promo_hunter    || false,
        doNotCall:         r.do_not_call        || false,
        isRescheduled:     r.is_rescheduled     || false,
        promoHunterStatus: r.promo_hunter_status || '',
        createdAt:      r.created_at,
      }));

      res.json({ success: true, customer: summary, bookings: bookingList });
    } catch (err) {
      sendError(res, err, 'Customer history error', 'Failed to fetch customer history');
    }
  }

  // ── getActivityLog ─────────────────────────────────────────────────────────
  async getActivityLog(req, res) {
    try {
      const { id } = req.params;
      const { rows } = await pool.query(
        `SELECT id, user_name, action, changes, created_at
         FROM booking_activity_log
         WHERE booking_id = $1
         ORDER BY created_at DESC
         LIMIT 200`,
        [id]
      );
      res.json({ success: true, log: rows });
    } catch (err) {
      console.error('Activity log error:', err);
      res.status(500).json({ error: 'Failed to load activity log' });
    }
  }

  // ── getKanbanBookings ──────────────────────────────────────────────────────
  async getKanbanBookings(req, res) {
    try {
      const date   = req.query.date   || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
      const branch = (req.query.branch || '').trim();

      const conds  = ["record_status != 'DELETED'", `appointment_date = $1::date`];
      const params = [date];
      if (branch && branch !== 'All') {
        conds.push(`branch = $2`);
        params.push(branch);
      }
      pushColumnFilters(conds, params, params.length + 1, req.query.cf);

      const { rows } = await pool.query(`
        SELECT
          record_id, booking_status, branch, appointment_time,
          first_name, last_name, treatment, total_price, payment_mode,
          agent, phone, is_ots, is_high_priority, is_meta_conversion, is_promo_hunter,
          do_not_call, is_rescheduled, follow_up_date, remarks
        FROM bookings
        WHERE ${conds.join(' AND ')}
        ORDER BY appointment_time ASC NULLS LAST, created_at ASC
      `, params);

      const bookings = rows.map(r => ({
        recordId:      r.record_id,
        status:        r.booking_status   || '',
        branch:        r.branch           || '',
        time:          r.appointment_time || '',
        firstName:     r.first_name       || '',
        lastName:      r.last_name        || '',
        treatment:     r.treatment        || '',
        totalPrice:    parseFloat(r.total_price) ?? 0,
        paymentMode:   normalizePaymentMode(r.payment_mode),
        agent:         r.agent            || '',
        phone:         r.phone            || '',
        isOts:            r.is_ots             || false,
        isHighPriority:   r.is_high_priority   || false,
        isMetaConversion: r.is_meta_conversion || false,
        isPromoHunter:    r.is_promo_hunter    || false,
        doNotCall:        r.do_not_call        || false,
        isRescheduled:    r.is_rescheduled     || false,
        followUpDate:     normDate(r.follow_up_date) || null,
        remarks:          r.remarks            || '',
      }));

      res.json({ success: true, date, bookings });
    } catch (err) {
      sendError(res, err, 'Kanban error', 'Failed to load kanban data');
    }
  }
}

// ── Promo hunter check ───────────────────────────────────────────────────────

async function checkPromoHunter(firstName, lastName, email, phone, socialMedia, companionFirstName, companionLastName) {
  try {
    const fullName        = normValue(`${firstName} ${lastName}`);
    const companionFull   = companionFirstName && companionLastName
      ? normValue(`${companionFirstName} ${companionLastName}`) : '';
    const emailNorm       = normalizeEmail(email);
    const phones          = phoneKeys(phone);   // the same number under any prefix (0…, 63…, bare)
    const socialNorm      = (socialMedia || '').toLowerCase().trim();

    if (!fullName && !emailNorm && !phones.length && !socialNorm && !companionFull) {
      return { status: 'Scheduled', matchReason: '', matchedSource: '', matchedRow: '', matchCount: 0 };
    }

    const { rows } = await pool.query(`
      SELECT record_id, first_name, last_name, branch,
             full_name_norm, email_norm, phone_norm, social_norm, companion_full_name_norm
      FROM bookings
      WHERE record_status != 'DELETED'
        AND (
          ($1 != '' AND full_name_norm = $1)
          OR ($2 != '' AND email_norm = $2)
          OR phone_norm = ANY($3::text[])
          OR ($4 != '' AND social_norm = $4)
          OR ($1 != '' AND companion_full_name_norm = $1)
          OR ($5 != '' AND full_name_norm = $5)
        )
      LIMIT 5
    `, [fullName, emailNorm, phones, socialNorm, companionFull]);

    if (!rows.length) {
      return { status: 'Scheduled', matchReason: '', matchedSource: '', matchedRow: '', matchCount: 0 };
    }

    const first = rows[0];
    let matchReason = '', matchedAs = 'customer';

    if (fullName && first.full_name_norm === fullName)                 { matchReason = 'Customer Name Match'; }
    else if (emailNorm && first.email_norm === emailNorm)               { matchReason = 'Email Match'; }
    else if (phones.includes(first.phone_norm))                          { matchReason = 'Phone Match'; }
    else if (socialNorm && first.social_norm === socialNorm)            { matchReason = 'Social Media Match'; }
    else if (companionFull && first.companion_full_name_norm === companionFull) { matchReason = 'Previously Companion'; matchedAs = 'companion'; }
    else if (companionFull && first.full_name_norm === companionFull)   { matchReason = 'Companion Match (was customer)'; matchedAs = 'companion'; }
    else                                                                { matchReason = 'Name Match'; }

    return {
      status: 'Promo hunter',
      matchReason,
      matchedSource: `${matchedAs} (${first.branch || ''})`,
      matchedRow:    first.record_id,
      matchCount:    rows.length
    };
  } catch (err) {
    console.error('[Promo Hunter Check] Error:', err);
    return { status: 'Scheduled', matchReason: '', matchedSource: '', matchedRow: '', matchCount: 0 };
  }
}

// ── Excel Import helpers (mirrors migrate-from-excel.js) ─────────────────────

function _str(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return null;
  const s = String(v).trim();
  return (s === '' || s === 'NaN' || s === 'undefined' || s === 'null') ? null : s;
}
function _bool(v) {
  if (typeof v === 'boolean') return v;
  if (v === null || v === undefined) return false;
  return ['TRUE', '1', 'YES'].includes(String(v).toUpperCase().trim());
}
function _price(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number' && !isNaN(v)) return v;
  const n = parseFloat(String(v).replace(/[₱,\s]/g, ''));
  return isNaN(n) ? 0 : n;
}
function _int(v) {
  const n = parseInt(v, 10);
  return isNaN(n) ? null : n;
}
function _isoTs(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString();
  const d = new Date(String(v));
  return isNaN(d.getTime()) ? null : d.toISOString();
}
function _dateOnly(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  if (isNaN(d.getTime())) return null;
  return d.toISOString().split('T')[0];
}
function _timeOnly(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  if (isNaN(d.getTime())) return null;
  const h = d.getHours(), m = d.getMinutes();
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

let _importIdCounter = 0;
function _genRecordId(createdAt) {
  const d = (createdAt instanceof Date && !isNaN(createdAt)) ? createdAt : new Date();
  const p = n => String(n).padStart(2, '0');
  const rand = (++_importIdCounter).toString(36).toUpperCase().padStart(3, '0')
             + Math.random().toString(36).toUpperCase().slice(2, 4);
  return `BK-${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}`
       + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
       + `-${rand.slice(0, 5)}`;
}

const IMPORT_COLS = [
  'record_id', 'record_status', 'created_at', 'branch', 'booking_status',
  'booking_date', 'booking_time', 'appointment_date', 'appointment_time',
  'cancellation_time',
  'first_name', 'last_name', 'age', 'gender', 'phone', 'email', 'social_media',
  'treatment', 'area', 'freebie', 'total_price', 'payment_mode',
  'companion_treatment', 'companion_first_name', 'companion_last_name',
  'companion_age', 'companion_gender', 'companion_freebie', 'companion_area',
  'agent', 'booking_details', 'remarks', 'purchase_details', 'ad_interacted',
  'email_norm', 'phone_norm', 'social_norm', 'full_name_norm',
  'companion_full_name_norm',
  'promo_hunter_status', 'match_reason', 'matched_source', 'matched_row',
  'last_checked_at',
  'cancel_validation', 'underage_status', 'underage_cancellation', 'db_status',
  'legacy_full_name', 'exclude_from_dashboards',
  'is_ots', 'is_ad_id', 'is_companion', 'is_high_priority',
  'do_not_call', 'is_rescheduled',
];
const IMPORT_N = IMPORT_COLS.length;

const IMPORT_SINGLE_SQL = `
  INSERT INTO bookings (${IMPORT_COLS.join(', ')})
  VALUES (${Array.from({ length: IMPORT_N }, (_, i) => `$${i + 1}`).join(', ')})
  ON CONFLICT (record_id) DO NOTHING
`;

function _rowToValues(row) {
  const createdAt = row[0] instanceof Date ? row[0] : null;
  const apptDt    = row[3] instanceof Date ? row[3] : null;
  const rawId     = _str(row[38]);
  return [
    rawId || _genRecordId(createdAt),
    _str(row[39]) || 'ACTIVE',
    _isoTs(createdAt),
    _str(row[1])  || '',
    _str(row[2])  || 'Scheduled',
    _dateOnly(createdAt),
    _timeOnly(createdAt),
    _dateOnly(apptDt),
    _timeOnly(apptDt),
    null,
    _str(row[4])  || '',
    _str(row[5])  || '',
    _int(row[6]),
    _str(row[7]),
    _str(row[14]),
    _str(row[16]),
    _str(row[15]),
    _str(row[8]),
    _str(row[9]),
    _str(row[10]),
    _price(row[12]),
    _str(row[13]),
    _str(row[11]),
    _str(row[20]),
    _str(row[21]),
    _int(row[22]),
    _str(row[23]),
    _str(row[24]),
    null,
    _str(row[17]),
    _str(row[18]),
    null,
    _str(row[43]),
    _str(row[19]),
    _str(row[29]),
    _str(row[30]),
    _str(row[31]),
    _str(row[32]),
    _str(row[33]),
    _str(row[34]),
    _str(row[35]),
    _str(row[36]),
    _str(row[37]),
    _isoTs(row[40] instanceof Date ? row[40] : null),
    _bool(row[25]),
    _str(row[26]),
    _bool(row[27]),
    _str(row[28]),
    _str(row[41]),
    _bool(row[42]),
    false, false, false, false, false, false,
  ];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function formatTime12h(timeStr) {
  if (!timeStr) return null;
  const [hStr, mStr] = timeStr.split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr || '0', 10);
  if (isNaN(h) || isNaN(m)) return timeStr;
  const ampm    = h >= 12 ? 'PM' : 'AM';
  const display = h % 12 || 12;
  return `${display}:${String(m).padStart(2, '0')} ${ampm}`;
}

function mapDrilldown(r) {
  return {
    firstName:  r.first_name || '',
    lastName:   r.last_name  || '',
    age:        r.age ?? null,
    branch:     r.branch     || '',
    date:       r.appointment_date ? new Date(r.appointment_date).toISOString().split('T')[0] : '',
    time:       r.appointment_time || '',
    treatment:  r.treatment  || '',
    totalPrice: parseFloat(r.total_price) || 0,
    status:     r.booking_status || '',
    phone:      r.phone      || '',
    email:      r.email      || '',
    agent:      r.agent      || ''
  };
}

// ── Import (attached outside class so it can be used as standalone middleware) ─
BookingController.prototype.importBookings = async function(req, res) {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const XLSX = require('xlsx');
    const wb = XLSX.read(req.file.buffer, { cellDates: true });
    const ws = wb.Sheets['MASTER_RECORDS'];
    if (!ws) {
      return res.status(400).json({
        error: `Sheet "MASTER_RECORDS" not found. Available sheets: ${wb.SheetNames.join(', ')}`
      });
    }

    const allRows  = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
    const dataRows = allRows
      .slice(1)
      .filter(r => r && r.some(v => v !== null && v !== undefined && v !== ''));

    const total     = dataRows.length;
    const BATCH     = 200;
    let inserted    = 0;
    let skipped     = 0;
    let errCount    = 0;
    const errDetails = [];

    for (let b = 0; b < total; b += BATCH) {
      const batch   = dataRows.slice(b, b + BATCH);
      const rowVals = batch.map(_rowToValues);

      const groups = rowVals.map((_, i) => {
        const start = i * IMPORT_N + 1;
        return `(${Array.from({ length: IMPORT_N }, (_, j) => `$${start + j}`).join(', ')})`;
      });

      const batchSql = `
        INSERT INTO bookings (${IMPORT_COLS.join(', ')})
        VALUES ${groups.join(',\n')}
        ON CONFLICT (record_id) DO NOTHING
      `;

      try {
        const result = await pool.query(batchSql, rowVals.flat());
        inserted += result.rowCount || 0;
        skipped  += batch.length - (result.rowCount || 0);
      } catch {
        for (let r = 0; r < rowVals.length; r++) {
          try {
            const res2 = await pool.query(IMPORT_SINGLE_SQL, rowVals[r]);
            inserted += res2.rowCount || 0;
          } catch (rowErr) {
            errCount++;
            if (errDetails.length < 20) {
              errDetails.push(`Row ${b + r + 2} (${rowVals[r][0]}): ${rowErr.message}`);
            }
            skipped++;
          }
        }
      }
    }

    return res.json({ total, inserted, skipped, errors: errCount, errDetails });
  } catch (err) {
    console.error('[importBookings] Fatal:', err.message);
    return res.status(500).json({ error: err.message });
  }
};

// Re-export the singleton with the patched method
module.exports = new BookingController();
