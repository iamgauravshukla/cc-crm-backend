'use strict';
const { phoneKeys, phoneSearchPatterns } = require('../utils/phone');
// One filter vocabulary for every screen that lists or aggregates bookings
// (Master Bookings + CSV, Kanban, Customer Lookup, Sales Report, Agent and Ad
// Performance). The client sends `cf`: a JSON array of
//   { field, op, values?, from?, to?, preset?, min?, max? }
// and every entry is ANDed.

const TODAY = "(NOW() AT TIME ZONE 'Asia/Manila')::date";

// Case- and whitespace-insensitive view of a text column
const norm = (expr) => `LOWER(REGEXP_REPLACE(TRIM(COALESCE(${expr},'')), '\\s+', ' ', 'g'))`;
const digits = (col) => `REGEXP_REPLACE(COALESCE(${col},''), '\\D', '', 'g')`;
const normValue = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const likeValue = (v) => `%${normValue(v).replace(/[\\%_]/g, '\\$&')}%`;

const text  = (col) => ({ kind: 'text',  col });
const phone = (col) => ({ kind: 'phone', col });
const bool  = (col) => ({ kind: 'bool',  col });
const range = (col) => ({ kind: 'range', col });
const date  = (col) => ({ kind: 'date',  col });

const PAYMENT = {
  cash:    `payment_mode ILIKE '%cash%'`,
  credit:  `payment_mode ILIKE '%credit%'`,
  debit:   `payment_mode ILIKE '%debit%'`,
  unknown: `(NULLIF(TRIM(payment_mode),'') IS NULL OR payment_mode ILIKE 'no data')`,
};
const HAS_PHONE = `NULLIF(phone_norm,'') IS NOT NULL`;
const HAS_EMAIL = `NULLIF(email_norm,'') IS NOT NULL`;
const CONTACT = {
  'phone & email':   `${HAS_PHONE} AND ${HAS_EMAIL}`,
  'has phone':       HAS_PHONE,
  'phone only':      `${HAS_PHONE} AND NOT (${HAS_EMAIL})`,
  'email only':      `${HAS_EMAIL} AND NOT (${HAS_PHONE})`,
  'no contact info': `NOT (${HAS_PHONE}) AND NOT (${HAS_EMAIL})`,
};

const FIELDS = {
  branch:             text('branch'),
  status:             text('booking_status'),
  agent:              text('agent'),
  treatment:          text('treatment'),
  promo:              text('promo'),
  area:               text('area'),
  freebie:            text('freebie'),
  firstName:          text('first_name'),
  lastName:           text('last_name'),
  gender:             text('gender'),
  phone:              phone('phone'),
  email:              text('email'),
  socialMedia:        text('social_media'),
  bookingDetails:     text('booking_details'),
  remarks:            text('remarks'),
  purchaseDetails:    text('purchase_details'),
  adInteracted:       text('ad_interacted'),
  companionFirstName: text('companion_first_name'),
  companionLastName:  text('companion_last_name'),
  companionPhone:     phone('companion_phone'),
  companionGender:    text('companion_gender'),
  companionTreatment: text('companion_treatment'),
  companionFreebie:   text('companion_freebie'),
  companionArea:      text('companion_area'),
  underageStatus:     text(`COALESCE(underage_status,'Approved')`),
  dbStatus:           text(`COALESCE(db_status,'Approved')`),
  paymentMode:        { kind: 'choice', map: PAYMENT },
  contact:            { kind: 'choice', map: CONTACT },
  age:                range('age'),
  price:              range('total_price'),
  companionAge:       range('companion_age'),
  appointmentDate:    date('appointment_date'),
  createdDate:        date('booking_date'),
  followUp:           date('follow_up_date'),
  isOts:              bool('is_ots'),
  isCompanion:        bool('is_companion'),
  isAdId:             bool('is_ad_id'),
  isMetaConversion:   bool('is_meta_conversion'),
  isPromoHunter:      bool('is_promo_hunter'),
  isHighPriority:     bool('is_high_priority'),
  cancelValidation:   bool('cancel_validation'),
};

const DATE_PRESETS = {
  today:     (c) => `${c} = ${TODAY}`,
  yesterday: (c) => `${c} = ${TODAY} - 1`,
  tomorrow:  (c) => `${c} = ${TODAY} + 1`,
  overdue:   (c) => `${c} < ${TODAY}`,
  thisMonth: (c) => `DATE_TRUNC('month', ${c}) = DATE_TRUNC('month', ${TODAY})`,
  lastMonth: (c) => `DATE_TRUNC('month', ${c}) = DATE_TRUNC('month', ${TODAY} - INTERVAL '1 month')`,
  next7:     (c) => `${c} >= ${TODAY} AND ${c} <= ${TODAY} + 7`,
  next30:    (c) => `${c} >= ${TODAY} AND ${c} <= ${TODAY} + 30`,
  last7:     (c) => `${c} >= ${TODAY} - 7 AND ${c} <= ${TODAY}`,
  last30:    (c) => `${c} >= ${TODAY} - 30 AND ${c} <= ${TODAY}`,
  last90:    (c) => `${c} >= ${TODAY} - 90 AND ${c} <= ${TODAY}`,
  any:       (c) => `${c} IS NOT NULL`,
};
// "This week" looks ahead for appointments and back for dates already in the past
const thisWeek = (c) => c === 'appointment_date'
  ? `${c} >= ${TODAY} AND ${c} <= ${TODAY} + (6 - EXTRACT(DOW FROM ${TODAY})::int)`
  : `${c} >= DATE_TRUNC('week', ${TODAY})::date AND ${c} <= ${TODAY}`;

class FilterError extends Error {}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);

function condition(f, bind) {
  const def = Object.hasOwn(FIELDS, f.field) ? FIELDS[f.field] : null;
  if (!def) throw new FilterError(`Unknown filter field: ${f.field}`);
  const values = (Array.isArray(f.values) ? f.values : [f.values]).map(normValue).filter(Boolean);
  const { col } = def;

  if (def.kind === 'bool') {
    if (f.op !== 'checked' && f.op !== 'unchecked') throw new FilterError(`Invalid operator for ${f.field}`);
    return `COALESCE(${col}, false) = ${f.op === 'checked'}`;
  }

  if (def.kind === 'choice') {
    const parts = values.filter(v => Object.hasOwn(def.map, v)).map(v => `(${def.map[v]})`);
    if (!parts.length) throw new FilterError(`Invalid value for ${f.field}`);
    // COALESCE: a NULL column must count as "not X", never drop out of the result
    const any = `COALESCE(${parts.join(' OR ')}, false)`;
    return f.op === 'isNot' ? `NOT ${any}` : any;
  }

  if (f.op === 'empty' || f.op === 'notEmpty') {
    const isEmpty = def.kind === 'text' || def.kind === 'phone' ? `NULLIF(TRIM(${col}),'') IS NULL` : `${col} IS NULL`;
    return f.op === 'empty' ? isEmpty : `NOT (${isEmpty})`;
  }

  if (def.kind === 'range') {
    const min = num(f.min), max = num(f.max), parts = [];
    if (min !== null) parts.push(`${col} >= ${bind(min)}`);
    if (max !== null) parts.push(`${col} <= ${bind(max)}`);
    if (!parts.length) throw new FilterError(`Enter a minimum or maximum for ${f.field}`);
    return parts.join(' AND ');
  }

  if (def.kind === 'date') {
    if (f.op === 'between') {
      if (!ISO_DATE.test(f.from || '') || !ISO_DATE.test(f.to || '')) throw new FilterError(`Invalid dates for ${f.field}`);
      return `${col} >= ${bind(f.from)}::date AND ${col} <= ${bind(f.to)}::date`;
    }
    if (f.preset === 'thisWeek') return thisWeek(col);
    if (!Object.hasOwn(DATE_PRESETS, f.preset)) throw new FilterError(`Invalid period for ${f.field}`);
    return DATE_PRESETS[f.preset](col);
  }

  if (!values.length) throw new FilterError(`Enter a value for ${f.field}`);
  if (def.kind === 'phone') {
    // 0917…, 63917… and 917… are the same number, with or without spaces
    const keys = values.flatMap(phoneKeys), likes = values.flatMap(phoneSearchPatterns);
    const same = [`${norm(col)} = ANY(${bind(values)}::text[])`];
    if (f.op === 'is' || f.op === 'isNot') {
      if (keys.length) same.push(`${digits(col)} = ANY(${bind(keys)}::text[])`);
      return `${f.op === 'isNot' ? 'NOT ' : ''}(${same.join(' OR ')})`;
    }
    if (f.op === 'contains' || f.op === 'notContains') {
      same.push(...values.map(v => `${norm(col)} LIKE ${bind(likeValue(v))}`));
      if (likes.length) same.push(`${digits(col)} LIKE ANY(${bind(likes)}::text[])`);
      return `${f.op === 'notContains' ? 'NOT ' : ''}(${same.join(' OR ')})`;
    }
  }
  switch (f.op) {
    case 'is':          return `${norm(col)} = ANY(${bind(values)}::text[])`;
    case 'isNot':       return `NOT (${norm(col)} = ANY(${bind(values)}::text[]))`;
    case 'contains':    return `(${values.map(v => `${norm(col)} LIKE ${bind(likeValue(v))}`).join(' OR ')})`;
    case 'notContains': return `NOT (${values.map(v => `${norm(col)} LIKE ${bind(likeValue(v))}`).join(' OR ')})`;
    default: throw new FilterError(`Invalid operator for ${f.field}`);
  }
}

// Appends the `cf` conditions; mutates conds/params and returns the next $ index.
function pushColumnFilters(conds, params, idx, raw) {
  if (!raw) return idx;
  let list;
  try { list = JSON.parse(raw); } catch { throw new FilterError('Filters are not valid JSON'); }
  if (!Array.isArray(list) || list.length > 50) throw new FilterError('Invalid filters');
  const bind = (v) => { params.push(v); return `$${idx++}`; };
  for (const f of list) conds.push(`(${condition(f || {}, bind)})`);
  return idx;
}

const FULL_NAME           = norm(`CONCAT_WS(' ', first_name, last_name)`);
const COMPANION_FULL_NAME = norm(`CONCAT_WS(' ', companion_first_name, companion_last_name)`);

// Free-text search. Stray or doubled spaces, in the query or in stored names,
// never stop a match.
function pushSearch(conds, params, idx, search) {
  if (!normValue(search)) return idx;
  const p = `$${idx++}`;
  params.push(likeValue(search));
  const cols = ['full_name_norm', 'email', 'phone', 'social_media', 'agent', 'treatment', 'branch', 'promo', 'companion_phone', 'companion_full_name_norm'];
  const any = [FULL_NAME, COMPANION_FULL_NAME, ...cols.map(norm)].map(e => `${e} LIKE ${p}`);
  const phones = phoneSearchPatterns(search);
  if (phones.length) {
    const q = `$${idx++}`;
    params.push(phones);
    any.push(...['phone', 'companion_phone'].map(c => `${digits(c)} LIKE ANY(${q}::text[])`));
  }
  conds.push(`(${any.join(' OR ')})`);
  return idx;
}

module.exports = { pushColumnFilters, pushSearch, FilterError, FULL_NAME, normValue, likeValue };
