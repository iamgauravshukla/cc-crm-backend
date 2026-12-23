'use strict';
// One phone format for the whole CRM. Whatever an agent types (+63…, 63…, 0917…, 917…)
// is stored as "0917 123 4567"; numbers from other countries keep "+<country code>…".
// Matching never depends on the prefix, so bookings saved before this rule still match.
// Keep in step with client/src/utils/phone.js.

const NO_PHONE = 'N/A';
const onlyDigits = (v) => String(v ?? '').replace(/\D/g, '');

// Number without its 0 / 63 prefix, or null when it isn't a complete Philippine number
const nationalPart = (digits, plus) => {
  const mobile = digits.match(/^(?:63|0|630)([89]\d{9})$/);
  if (mobile && !(plus && digits[0] === '0')) return mobile[1];
  if (/^9\d{9}$/.test(digits)) return digits;                       // 917 123 4567
  const landline = digits.match(/^(?:63|0)([2-8]\d{8})$/);
  return landline ? landline[1] : null;
};

const formatNational = (n) => {
  if (n.length === 10)  return `0${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
  if (n[0] === '2')     return `02 ${n.slice(1, 5)} ${n.slice(5)}`;
  return `0${n.slice(0, 2)} ${n.slice(2, 5)} ${n.slice(5)}`;
};

// → { value } in the stored format, or { error } saying what to fix
function parsePhone(raw) {
  let s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return { value: '' };
  // Agents typed 0000 when the client gave no number; that must never match another client
  if (/^n\/?a$/i.test(s) || /^0+$/.test(s)) return { value: NO_PHONE };
  if (/\d/.test(s)) s = s.replace(/o/gi, '0');                       // O9171234567 → 09171234567
  if (/[^0-9+()\-\s./]/.test(s)) return { error: 'must be digits, not a name (type N/A if the client gave none)' };
  let digits = onlyDigits(s);
  if (digits.length > 15) return { error: 'is too long for a phone number. Is it an Ad ID?' };
  let plus = s.replace(/^[(\s]+/, '').startsWith('+');
  if (!plus && digits.startsWith('00')) { plus = true; digits = digits.slice(2); }

  const national = nationalPart(digits, plus);
  if (national) return { value: formatNational(national), national };
  if (plus && !digits.startsWith('63') && /^[1-9]\d{7,14}$/.test(digits)) return { value: `+${digits}` };
  return { error: 'must be a complete number like 0917 123 4567 (outside the Philippines, start with + and the country code)' };
}

// Digits kept in phone_norm
const phoneNorm = (v) => onlyDigits(v);

// Every phone_norm an earlier booking may hold for this same number
function phoneKeys(v) {
  const p = parsePhone(v);
  if (p.national) return ['', '0', '63', '630', '0063'].map(prefix => prefix + p.national);
  if (p.value && p.value !== NO_PHONE) { const d = onlyDigits(p.value); return [d, `00${d}`]; }
  const d = onlyDigits(v);
  return p.error && d.length >= 7 && d.length <= 15 ? [d] : [];
}

// LIKE patterns (on digits only) for a typed search such as "0917 123" or "+63917"
function phoneSearchPatterns(query) {
  const s = String(query ?? '').trim();
  const d = onlyDigits(s);
  if (d.length < 4 || /[^0-9+()\-\s./]/.test(s)) return [];
  const { national } = parsePhone(s);
  if (national) return [`%${national}`];
  const rest = d.replace(/^(?:0063|630|63|0)/, '');
  return rest !== d && rest.length >= 3 ? [`%${d}%`, `${rest}%`, `0${rest}%`, `63${rest}%`] : [`%${d}%`];
}

// For display/export: the standard format when the stored value is a real number, else as stored
const displayPhone = (v) => { const p = parsePhone(v); return p.error || !p.value ? (v ?? '') : p.value; };

module.exports = { parsePhone, phoneNorm, phoneKeys, phoneSearchPatterns, displayPhone, NO_PHONE };
