// Calendar-date helpers. WayFare operates in Karachi, so "today" is the date in Asia/Karachi (UTC+5),
// not the server's clock zone (AWS servers run in UTC).

const TIME_ZONE = 'Asia/Karachi';
const DAY_MS = 24 * 60 * 60 * 1000;

const karachiFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

// Today's date in Karachi as YYYY-MM-DD
function todayInKarachi(now = new Date()) {
  return karachiFormatter.format(now);
}

// Strictly parses YYYY-MM-DD into a UTC-midnight Date; returns null for anything else or impossible dates (e.g. 2026-02-31)
function parseDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return date;
}

// Whole days from a to b (both YYYY-MM-DD)
function daysBetween(a, b) {
  return Math.round((parseDateOnly(b) - parseDateOnly(a)) / DAY_MS);
}

// YYYY-MM-DD shifted by n days
function addDays(dateStr, n) {
  const date = parseDateOnly(dateStr);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

// Number of calendar days two inclusive ranges share (0 if they don't overlap)
function overlapDays(startA, endA, startB, endB) {
  const start = startA > startB ? startA : startB;
  const end = endA < endB ? endA : endB;
  return end < start ? 0 : daysBetween(start, end) + 1;
}

module.exports = {
  TIME_ZONE,
  todayInKarachi,
  parseDateOnly,
  daysBetween,
  addDays,
  overlapDays
};
