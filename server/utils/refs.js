// Enquiry reference numbers: ENQ-YYYY-MMNN (NN resets monthly, grows past 99).
//
// Lived inside the website enquiry route until the online estimator needed to give a
// reference to leads that arrive by other doors (hipages, a lead typed in by hand). One
// counter, one format, wherever the lead came from.
//
// Sydney time, not server time: Railway runs UTC, so without this the month would roll
// over at 10 or 11 am on the 1st and the first morning's enquiries would be numbered into
// the previous month.
const { settingGet, settingSet } = require('../db');

function sydneyParts(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).reduce((a, x) => (a[x.type] = x.value, a), {});
  return { year: p.year, month: p.month, day: p.day, ymd: `${p.year}-${p.month}-${p.day}` };
}

// `when` lets a lead that arrived before every enquiry was numbered take a number from the
// month it actually came in, so references stay in date order.
function nextRef(when) {
  const { year, month } = sydneyParts(when instanceof Date && !isNaN(when) ? when : new Date());
  const key = `enquiry_seq_${year}${month}`;
  const n = (parseInt(settingGet(key) || '0', 10) || 0) + 1;
  settingSet(key, String(n));
  return `ENQ-${year}-${month}${String(n).padStart(2, '0')}`;
}

// Which day's to-do list a brand-new enquiry goes on (v63).
//   · before 4 pm, Monday to Saturday  → today
//   · from 4 pm, or any time on Sunday → the next working day (Monday to Saturday)
// The phone notification still goes straight away; this only decides the day it is listed under.
const TODO_CUTOFF_HOUR = 16;
function todoDay(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false, weekday: 'short' })
    .formatToParts(d).reduce((a, x) => (a[x.type] = x.value, a), {});
  const day = new Date(Date.UTC(+p.year, +p.month - 1, +p.day));
  const late = (parseInt(p.hour, 10) % 24) >= TODO_CUTOFF_HOUR;
  if (late || p.weekday === 'Sun') day.setUTCDate(day.getUTCDate() + 1);
  if (day.getUTCDay() === 0) day.setUTCDate(day.getUTCDate() + 1);          // never a Sunday
  return day.toISOString().slice(0, 10);
}

module.exports = { sydneyParts, nextRef, todoDay, TODO_CUTOFF_HOUR };
