// Dependency-free input validation for fleet data (cars and maintenance records).
// Each validator returns a cleaned object containing only known fields, or throws a 400 ValidationError.

class ValidationError extends Error {
  constructor(errors) {
    super(errors.join(' '));
    this.name = 'ValidationError';
    this.status = 400;
    this.errors = errors;
  }
}

const CAR_CATEGORIES = ['Sedan', 'SUV', 'Hatchback', 'Luxury'];
const TRANSMISSIONS = ['Automatic', 'Manual'];
const FUEL_TYPES = ['Petrol', 'Hybrid', 'Diesel', 'Electric'];
const CAR_STATUSES = ['available', 'maintenance', 'rented'];
// Shipped with the app, so listings without a photo still look right offline
const DEFAULT_CAR_IMAGE = '/assets/images/car-placeholder.svg';
// Photos uploaded through POST /api/fleet/cars/:id/photo, and the placeholder
const INTERNAL_IMAGE = /^\/api\/cars\/[A-Za-z0-9_-]{1,64}\/photo(\?v=\d{1,16})?$/;

// Control characters and angle brackets have no place in names, titles or plates
const UNSAFE_TEXT = /[\u0000-\u001f\u007f<>]/;

const CAR_RULES = {
  title: { type: 'text', label: 'Title', min: 3, max: 100, required: true },
  make: { type: 'text', label: 'Make', min: 1, max: 50, required: true },
  model: { type: 'text', label: 'Model', min: 1, max: 50, required: true },
  year: { type: 'int', label: 'Year', min: 1990, max: new Date().getFullYear() + 1, required: true },
  category: { type: 'enum', label: 'Category', values: CAR_CATEGORIES, default: 'Sedan' },
  transmission: { type: 'enum', label: 'Transmission', values: TRANSMISSIONS, default: 'Automatic' },
  fuel_type: { type: 'enum', label: 'Fuel type', values: FUEL_TYPES, default: 'Petrol' },
  seats: { type: 'int', label: 'Seats', min: 2, max: 15, default: 5 },
  luggage_capacity: { type: 'int', label: 'Luggage capacity', min: 0, max: 10, default: 2 },
  daily_rate: { type: 'number', label: 'Daily rate', min: 500, max: 1000000, required: true },
  security_deposit: { type: 'number', label: 'Security deposit', min: 1000, max: 2000000, default: 15000 },
  location_area: { type: 'text', label: 'Location', min: 2, max: 100, required: true },
  plate_number: { type: 'plate', label: 'Plate number', min: 2, max: 20, required: true },
  image_url: { type: 'image_url', label: 'Image URL', max: 500, default: DEFAULT_CAR_IMAGE },
  features: { type: 'list', label: 'Features', maxItems: 20, itemMax: 40, default: [] },
  mileage_limit_km: { type: 'int', label: 'Mileage limit', min: 50, max: 2000, default: 150 },
  excess_km_rate: { type: 'number', label: 'Excess km rate', min: 1, max: 10000, default: 30 },
  status: { type: 'enum', label: 'Status', values: CAR_STATUSES, default: 'available' }
};

// Fields an owner may change after listing (plate, make, model, year are fixed)
const CAR_UPDATABLE_FIELDS = [
  'title', 'category', 'transmission', 'fuel_type', 'seats', 'luggage_capacity',
  'daily_rate', 'security_deposit', 'status', 'location_area',
  'image_url', 'features', 'mileage_limit_km', 'excess_km_rate'
];

const MAINTENANCE_RULES = {
  car_id: { type: 'text', label: 'Car', min: 1, max: 64, required: true },
  service_type: { type: 'text', label: 'Service type', min: 3, max: 150, required: true },
  cost: { type: 'number', label: 'Cost', min: 1, max: 5000000, required: true },
  service_date: { type: 'date', label: 'Service date', required: true },
  notes: { type: 'free_text', label: 'Notes', max: 1000, default: '' }
};

// Recording a car's return. returned_on defaults to today (decided by BookingEngine.recordReturn);
// km_driven is optional because not every car's odometer is noted.
const RETURN_RULES = {
  returned_on: { type: 'date', label: 'Return date' },
  km_driven: { type: 'int', label: 'Kilometres driven', min: 0, max: 100000 },
  damage_charge: { type: 'int', label: 'Damage charge', min: 0, max: 2000000, default: 0 },
  notes: { type: 'free_text', label: 'Notes', max: 500, default: '' }
};

function isBlank(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

// Returns { value } or { error }
function checkField(rule, raw) {
  const { label } = rule;

  switch (rule.type) {
    case 'text':
    case 'plate':
    case 'free_text': {
      if (typeof raw !== 'string') return { error: `${label} must be text.` };
      let value = raw.trim();
      if (rule.type === 'plate') value = value.toUpperCase();
      if (rule.min && value.length < rule.min) return { error: `${label} must be at least ${rule.min} characters.` };
      if (value.length > rule.max) return { error: `${label} must be at most ${rule.max} characters.` };
      if (rule.type !== 'free_text' && UNSAFE_TEXT.test(value)) return { error: `${label} contains characters that are not allowed.` };
      if (rule.type === 'plate' && !/^[A-Z0-9][A-Z0-9 -]*$/.test(value)) {
        return { error: `${label} may only contain letters, digits, spaces and hyphens.` };
      }
      return { value };
    }

    case 'int':
    case 'number': {
      if (typeof raw !== 'number' && typeof raw !== 'string') return { error: `${label} must be a number.` };
      const value = Number(raw);
      if (!Number.isFinite(value)) return { error: `${label} must be a number.` };
      if (rule.type === 'int' && !Number.isInteger(value)) return { error: `${label} must be a whole number.` };
      if (value < rule.min || value > rule.max) return { error: `${label} must be between ${rule.min} and ${rule.max}.` };
      return { value };
    }

    case 'enum': {
      if (!rule.values.includes(raw)) return { error: `${label} must be one of: ${rule.values.join(', ')}.` };
      return { value: raw };
    }

    case 'image_url':
    case 'https_url': {
      if (typeof raw !== 'string' || raw.length > rule.max) return { error: `${label} must be a URL of at most ${rule.max} characters.` };
      const trimmed = raw.trim();
      if (rule.type === 'image_url' && (trimmed === DEFAULT_CAR_IMAGE || INTERNAL_IMAGE.test(trimmed))) {
        return { value: trimmed };
      }
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch (e) {
        return { error: `${label} must be a valid URL.` };
      }
      if (parsed.protocol !== 'https:') return { error: `${label} must start with https://.` };
      if (parsed.username || parsed.password) return { error: `${label} must not contain credentials.` };
      const host = parsed.hostname.toLowerCase();
      if (host === 'localhost' || host.endsWith('.local') || host.startsWith('[') || /^(\d{1,3}\.){3}\d{1,3}$/.test(host)) {
        return { error: `${label} must use a public HTTPS domain name.` };
      }
      return { value: parsed.href };
    }

    case 'list': {
      const items = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : null);
      if (!items) return { error: `${label} must be a list.` };
      const value = [];
      for (const item of items) {
        if (typeof item !== 'string') return { error: `${label} must be a list of text values.` };
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (trimmed.length > rule.itemMax || UNSAFE_TEXT.test(trimmed)) {
          return { error: `Each feature must be at most ${rule.itemMax} characters without < or >.` };
        }
        value.push(trimmed);
      }
      if (value.length > rule.maxItems) return { error: `${label} may contain at most ${rule.maxItems} items.` };
      return { value };
    }

    case 'date': {
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return { error: `${label} must be a date (YYYY-MM-DD).` };
      const date = new Date(`${raw}T00:00:00Z`);
      // Reject impossible dates such as 2026-02-31, which JavaScript would silently roll over
      if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== raw) return { error: `${label} is not a real calendar date.` };
      return { value: raw };
    }

    default:
      throw new Error(`Unknown validation rule type: ${rule.type}`);
  }
}

// mode 'create': required fields enforced, defaults applied. mode 'update': only provided fields are checked and returned.
function validate(rules, input, { mode = 'create', fields = Object.keys(rules) } = {}) {
  const body = input && typeof input === 'object' ? input : {};
  const errors = [];
  const clean = {};

  for (const field of fields) {
    const rule = rules[field];
    const raw = body[field];

    if (isBlank(raw)) {
      if (mode === 'create') {
        if (rule.required) errors.push(`${rule.label} is required.`);
        else if (rule.default !== undefined) clean[field] = rule.default;
      }
      continue;
    }

    const result = checkField(rule, raw);
    if (result.error) errors.push(result.error);
    else clean[field] = result.value;
  }

  if (errors.length > 0) throw new ValidationError(errors);
  return clean;
}

function validateNewCar(body) {
  // New listings always start as available; status is not taken from the request
  const clean = validate(CAR_RULES, body, { mode: 'create', fields: Object.keys(CAR_RULES).filter(f => f !== 'status') });
  if (clean.image_url && INTERNAL_IMAGE.test(clean.image_url)) {
    throw new ValidationError(['Upload the car photo after saving, or provide an https:// URL.']);
  }
  return clean;
}

function validateCarUpdate(body, { carId = null } = {}) {
  const clean = validate(CAR_RULES, body, { mode: 'update', fields: CAR_UPDATABLE_FIELDS });
  if (Object.keys(clean).length === 0) {
    throw new ValidationError([`Provide at least one field to update: ${CAR_UPDATABLE_FIELDS.join(', ')}.`]);
  }
  if (carId && clean.image_url && INTERNAL_IMAGE.test(clean.image_url) && !clean.image_url.startsWith(`/api/cars/${carId}/photo`)) {
    throw new ValidationError(['Image URL cannot point to another vehicle\'s uploaded photo.']);
  }
  return clean;
}

function validateMaintenance(body) {
  return validate(MAINTENANCE_RULES, body, { mode: 'create' });
}

// Returns { returnedOn, kmDriven, damageCharge, notes } in the shape BookingEngine.recordReturn takes
function validateReturn(body) {
  const clean = validate(RETURN_RULES, body, { mode: 'create' });
  return {
    returnedOn: clean.returned_on || null,
    kmDriven: clean.km_driven ?? null,
    damageCharge: clean.damage_charge,
    notes: clean.notes
  };
}

module.exports = {
  ValidationError,
  validateNewCar,
  validateCarUpdate,
  validateMaintenance,
  validateReturn
};
