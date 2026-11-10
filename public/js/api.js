// Central API helper with token injection and error handling
const API = {
  getToken() {
    return localStorage.getItem('wayfare_token');
  },

  setToken(token) {
    if (token) {
      localStorage.setItem('wayfare_token', token);
    } else {
      localStorage.removeItem('wayfare_token');
    }
  },

  async request(endpoint, options = {}) {
    const headers = options.headers || {};

    // Don't set Content-Type for FormData (the browser adds the multipart boundary)
    if (!(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }

    const token = this.getToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const response = await fetch(`/api${endpoint}`, { ...options, headers });
    const type = response.headers.get('Content-Type') || '';
    const data = type.includes('application/json') ? await response.json() : {};
    if (!response.ok) {
      const err = new Error(data.message || `Request failed (HTTP ${response.status})`);
      err.status = response.status;
      err.data = data;
      throw err;
    }
    return data;
  },

  get(endpoint) {
    return this.request(endpoint, { method: 'GET' });
  },

  post(endpoint, body, headers = {}) {
    const isFormData = body instanceof FormData;
    return this.request(endpoint, {
      method: 'POST',
      headers: { ...headers },
      body: isFormData ? body : JSON.stringify(body || {})
    });
  },

  put(endpoint, body) {
    return this.request(endpoint, { method: 'PUT', body: JSON.stringify(body || {}) });
  },

  delete(endpoint) {
    return this.request(endpoint, { method: 'DELETE' });
  },

  // Fetch a protected file (e.g. a KYC document) with the auth header.
  // Resolves to { blob } for files, or { data } when the server answers with JSON instead.
  async getFile(endpoint) {
    const token = this.getToken();
    const response = await fetch(`/api${endpoint}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    const contentType = response.headers.get('Content-Type') || '';

    if (contentType.includes('application/json')) {
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || `HTTP Error ${response.status}`);
      return { data };
    }
    if (!response.ok) throw new Error(`HTTP Error ${response.status}`);
    return { blob: await response.blob() };
  }
};

// A random key that lets the server recognise a repeated request (sent as Idempotency-Key).
// getRandomValues works on plain http too, unlike crypto.randomUUID, so this also works over the local network.
function newRequestKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// Escape untrusted values before interpolating them into HTML templates.
// Every server- or user-supplied value rendered via innerHTML must go through this.
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHTML(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
}

// Only allow https images or images served by this site; anything else (javascript:, data:, http:) gets a placeholder
const FALLBACK_CAR_IMAGE = '/assets/images/car-placeholder.svg';

// A car photo that fails to load (no internet for stock photos, a removed file) shows the placeholder instead.
// Error events don't bubble, so listen in the capture phase.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img instanceof HTMLImageElement && img.dataset.carPhoto !== undefined && !img.src.endsWith(FALLBACK_CAR_IMAGE)) {
    img.src = FALLBACK_CAR_IMAGE;
  }
}, true);

function safeImageURL(url) {
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.protocol === 'https:' || parsed.origin === window.location.origin) {
      return parsed.href;
    }
  } catch (e) {
    // fall through to placeholder
  }
  return FALLBACK_CAR_IMAGE;
}

// Calendar date (YYYY-MM-DD) in Karachi, offset by a number of days.
// The server checks booking dates against Karachi's "today", so the UI must use the same calendar.
const KARACHI_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' });

function karachiDate(offsetDays = 0) {
  const date = new Date(`${KARACHI_DATE.format(new Date())}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

// A YYYY-MM-DD date moved by a number of days
function shiftDate(dateStr, days) {
  const date = new Date(`${dateStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// Booking limits, mirrored from server/services/bookingEngine.js (MAX_RENTAL_DAYS, MAX_ADVANCE_DAYS).
// These only guide the date pickers and messages; the server enforces the real rule.
const BOOKING_RULES = { maxRentalDays: 30, maxAdvanceDays: 365 };

// Returns a message when a pickup/return pair breaks a booking rule, or null when it is fine
function bookingDatesProblem(start, end) {
  if (start < karachiDate(0)) return 'The pickup date is in the past.';
  if (end < start) return 'The return date must be on or after the pickup date.';
  if (rentalDays(start, end) > BOOKING_RULES.maxRentalDays) return `A single rental can be at most ${BOOKING_RULES.maxRentalDays} days.`;
  if (daysBetween(karachiDate(0), start) > BOOKING_RULES.maxAdvanceDays) return `Pickup dates can be at most ${BOOKING_RULES.maxAdvanceDays} days ahead.`;
  return null;
}

// Whole days between two YYYY-MM-DD dates
function daysBetween(a, b) {
  return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}

// Days charged for a rental: every calendar day the car is yours, pickup and return day included
// (10 to 12 Oct is 3 days). Mirrors rentalDays() in server/services/bookingEngine.js.
function rentalDays(start, end) {
  return daysBetween(start, end) + 1;
}

// Last return date allowed for a pickup date (a 30-day rental ends on day 30, not day 31)
function lastReturnDate(start) {
  return shiftDate(start, BOOKING_RULES.maxRentalDays - 1);
}

const isISODate = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime());

// "2026-10-25" -> "Sun, 25 Oct 2026"
function formatDate(value) {
  if (!isISODate(value)) return value || '';
  return new Date(`${value}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

// "2026-10-25" -> "Sun 25 Oct" (compact, for route lines)
function formatDayMonth(value) {
  if (!isISODate(value)) return value || '';
  return new Date(`${value}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
}

// ISO timestamp -> "25 Oct 2026, 4:32 pm" in Karachi time
function formatDateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Karachi' });
}

// Pakistani rupees, written the way prices appear locally: "Rs 9,500"
function formatPKR(amount) {
  const value = Number(amount || 0);
  return `${value < 0 ? '−' : ''}Rs\u00A0${Math.abs(value).toLocaleString('en-US')}`;
}

// "Clifton Block 4 (Near Boat Basin), Karachi" -> "Clifton Block 4"
function shortHub(hub) {
  return String(hub || '').replace(/,\s*Karachi$/i, '').replace(/\s*\(.*?\)/g, '').trim();
}

// Show only the last digits of an identity number, e.g. "•••••-•••••67-1"
function maskCNIC(cnic) {
  const text = String(cnic || '');
  return text.replace(/\d(?=[\d-]{4})/g, '•');
}

// Human-friendly booking status, shown as a small coloured dot plus label
const BOOKING_STATUS = {
  confirmed: { label: 'Upcoming', tone: 'upcoming' },
  active: { label: 'On trip', tone: 'active' },
  completed: { label: 'Completed', tone: 'done' },
  cancelled: { label: 'Cancelled', tone: 'cancelled' },
  pending_payment: { label: 'Awaiting payment', tone: 'upcoming' },
  overdue: { label: 'Overdue', tone: 'overdue' }
};

// Accepts a status string or a booking (a trip past its return date that hasn't been checked in shows as overdue)
function bookingStatusBadge(statusOrBooking) {
  const status = typeof statusOrBooking === 'object' && statusOrBooking !== null
    ? (statusOrBooking.overdue ? 'overdue' : statusOrBooking.status)
    : statusOrBooking;
  const info = BOOKING_STATUS[status] || { label: status, tone: 'upcoming' };
  return `<span class="trip-status tone-${info.tone}"><span class="status-dot" aria-hidden="true"></span>${escapeHTML(info.label)}</span>`;
}

// What happened to the refundable deposit, in words
const DEPOSIT_STATUS = {
  held: 'held until return',
  refunded: 'refunded',
  partially_refunded: 'partly refunded',
  withheld: 'kept for charges'
};

function depositStatusText(b) {
  if (b.payment_status === 'refunded') return 'refunded';
  return DEPOSIT_STATUS[b.deposit_status] || 'held until return';
}

// Lines explaining a return settlement (late days, extra km, damage), or [] when the car came back clean.
// Each item is [label, amount in PKR].
function settlementLines(b) {
  if (!b.returned_on) return [];
  const lines = [];
  if (Number(b.late_fee) > 0) lines.push([`Late return, ${Number(b.late_days)} ${Number(b.late_days) === 1 ? 'day' : 'days'}`, Number(b.late_fee)]);
  if (Number(b.excess_km_charge) > 0) lines.push([`Extra ${Number(b.excess_km)} km`, Number(b.excess_km_charge)]);
  if (Number(b.damage_charge) > 0) lines.push(['Damage', Number(b.damage_charge)]);
  return lines;
}

// Pickup -> return drawn as a short route line (used on booking cards and receipts)
function routeHTML(fromHub, fromDate, toHub, toDate) {
  return `
    <div class="route">
      <div class="route-stop"><span class="route-hub">${escapeHTML(shortHub(fromHub))}</span><span class="route-date">${escapeHTML(formatDayMonth(fromDate))}</span></div>
      <div class="route-stop route-end"><span class="route-hub">${escapeHTML(shortHub(toHub))}</span><span class="route-date">${escapeHTML(formatDayMonth(toDate))}</span></div>
    </div>`;
}

// One place that opens/closes every modal: backdrop click, [data-close-modal] buttons and the Escape key
const Modal = {
  open(id) {
    const modal = document.getElementById(id);
    if (!modal) return;
    modal.classList.add('active');
    const focusable = modal.querySelector('input:not([type=hidden]), select, textarea, button:not(.modal-close)');
    if (focusable) setTimeout(() => focusable.focus(), 50);
  },

  close(id) {
    const modal = typeof id === 'string' ? document.getElementById(id) : id;
    if (!modal || !modal.classList.contains('active')) return;
    modal.classList.remove('active');
    modal.dispatchEvent(new CustomEvent('modal:closed'));
  },

  init() {
    document.querySelectorAll('.modal-overlay').forEach(modal => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-close-modal]')) this.close(modal);
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const open = [...document.querySelectorAll('.modal-overlay.active')].pop();
      if (open) this.close(open);
    });
  }
};

// Global Toast Notifications
function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');

  const text = document.createElement('span');
  text.textContent = message;

  toast.append(text);
  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('toast-leaving');
    setTimeout(() => toast.remove(), 300);
  }, type === 'error' ? 6000 : 4000);
}
