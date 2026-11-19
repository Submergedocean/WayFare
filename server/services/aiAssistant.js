const db = require('../db');
const BookingEngine = require('./bookingEngine');
const { todayInKarachi, addDays, parseDateOnly } = require('./dates');

// Local rule-based assistant. It reads the live fleet (seats, prices, deposits, availability) instead of
// returning fixed text, and understands common English and Roman Urdu phrasing.
// (Amazon Bedrock can replace this in the cloud phase; see AWS-03 in docs/CLAUDE_REVIEW_AND_CHANGELOG.md.)

const CATEGORY_WORDS = {
  SUV: ['suv', 'jeep', '4x4', 'offroad', 'off-road'],
  Sedan: ['sedan', 'saloon'],
  Hatchback: ['hatchback', 'small car', 'chhoti', 'choti'],
  Luxury: ['luxury', 'vip', 'executive', 'protocol', 'wedding', 'shaadi', 'shadi', 'barat']
};
const CHEAP_WORDS = ['cheap', 'cheapest', 'budget', 'economical', 'economy', 'affordable', 'student', 'commute', 'sasti', 'sasta', 'kam qeemat', 'kam price'];
const BIG_WORDS = ['big car', 'large car', 'bari gari', 'bari gaari', 'bara', 'bari'];
const LONG_TRIP_WORDS = ['highway', 'motorway', 'gwadar', 'hyderabad', 'murree', 'northern', 'hunza', 'skardu', 'lahore', 'islamabad', 'long trip', 'road trip', 'luggage', 'safar'];

const has = (text, words) => words.some(w => text.includes(w));
const pkr = n => `Rs ${Number(n).toLocaleString('en-US')}`;

function parsePassengers(text) {
  const match = text.match(/(\d{1,2})\s*(people|persons|person|passengers|pax|members|log|afraad|adults|seater|seats?)\b/);
  if (match) return parseInt(match[1], 10);
  if (has(text, ['big family', 'large family', 'bari family'])) return 7;
  if (has(text, ['family', 'ghar wale', 'gharwale'])) return 5;
  return null;
}

function parseBudget(text) {
  const match = text.match(/(?:under|below|less than|max(?:imum)?|up ?to|within|budget(?: of| is)?|tak|se kam)\s*(?:pkr|rs\.?|rupees)?\s*(\d[\d,]*)\s*(k)?\b/)
    || text.match(/(?:pkr|rs\.?)\s*(\d[\d,]*)\s*(k)?\b/)
    || text.match(/\b(\d+)\s*(k)\b/);
  if (!match) return null;
  const value = parseInt(match[1].replace(/,/g, ''), 10) * (match[2] ? 1000 : 1);
  return value >= 1000 ? value : null;
}

// Returns { start, days } for phrases like "tomorrow", "kal", "2026-11-03", "this weekend", "for 3 days".
// Days are calendar days, pickup and return day included (the booking policy in bookingEngine.js).
function parseDates(text, today) {
  let start = null;
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso && parseDateOnly(iso[1])) start = iso[1];
  else if (has(text, ['day after tomorrow', 'parson', 'parso'])) start = addDays(today, 2);
  else if (has(text, ['tomorrow', 'kal '])) start = addDays(today, 1);
  else if (/\bkal\b/.test(text)) start = addDays(today, 1);
  else if (has(text, ['today', 'aaj', 'tonight', 'right now'])) start = today;
  else if (has(text, ['weekend'])) {
    const weekday = parseDateOnly(today).getUTCDay(); // 6 = Saturday
    start = addDays(today, (6 - weekday + 7) % 7);
  }

  const duration = text.match(/(\d{1,2})\s*(days?|din|nights?)/);
  // Never suggest a range longer than a booking is allowed to be; a weekend is Saturday and Sunday
  const days = duration
    ? Math.min(BookingEngine.MAX_RENTAL_DAYS, Math.max(1, parseInt(duration[1], 10)))
    : (has(text, ['weekend']) ? 2 : 1);
  return start ? { start, days } : null;
}

// True when `word` appears in `text` as a whole word. Plain string search on purpose: make and model are typed by
// fleet owners, so they must never be turned into a regular expression (a name like "Vitz((((" would crash the
// assistant for everyone, and a crafted one could freeze the server).
const isWordChar = ch => ch !== undefined && /[a-z0-9]/.test(ch);
function containsWord(text, word) {
  let from = 0;
  for (;;) {
    const at = text.indexOf(word, from);
    if (at === -1) return false;
    if (!isWordChar(text[at - 1]) && !isWordChar(text[at + word.length])) return true;
    from = at + 1;
  }
}

function findNamedCar(text, cars) {
  return cars.find(car => {
    const words = `${car.make} ${car.model}`.toLowerCase().split(/\s+/).filter(w => w.length >= 4);
    return words.some(w => containsWord(text, w));
  }) || null;
}

function describeCar(car) {
  return `**${car.title}**: ${car.seats} seats, ${car.transmission.toLowerCase()}, ${car.fuel_type.toLowerCase()}, ` +
    `${pkr(car.daily_rate)}/day + ${pkr(car.security_deposit)} refundable deposit, pickup at ${car.location_area}.`;
}

function fleetFacts(cars) {
  const values = key => cars.map(c => Number(c[key])).filter(n => Number.isFinite(n));
  const range = key => {
    const v = values(key);
    return v.length ? [Math.min(...v), Math.max(...v)] : [0, 0];
  };
  return { deposit: range('security_deposit'), mileage: range('mileage_limit_km'), excess: range('excess_km_rate'), rate: range('daily_rate') };
}

function infoReply(text, cars) {
  const facts = fleetFacts(cars);

  if (has(text, ['document', 'cnic', 'license', 'licence', 'kyc', 'requirement', 'paperless', 'verify', 'verification'])) {
    return '**What you need to rent:**\n' +
      '- Your **CNIC** (front and back photo or PDF)\n' +
      '- Your **driving licence** (photo or PDF)\n\n' +
      'Upload them under **My Bookings & KYC**. A WayFare admin reviews them, and once you are verified you can book any available car online.';
  }
  if (has(text, ['cancel', 'cancellation', 'refund policy'])) {
    return '**Cancellation:** you can cancel a confirmed booking online up to the day before pickup (Karachi time). ' +
      'The rental fee and the security deposit are then marked for refund. From the pickup day onwards, please contact WayFare support.';
  }
  if (has(text, ['deposit', 'refund', 'payment', 'pay ', 'jazzcash', 'easypaisa', 'card'])) {
    return '**Payments and deposits:**\n' +
      '- Pay with **JazzCash**, **Easypaisa** or a **debit/credit card**.\n' +
      `- Every car has a refundable security deposit, currently between ${pkr(facts.deposit[0])} and ${pkr(facts.deposit[1])} depending on the car.\n` +
      '- The deposit is returned after the car is checked back in, or straight away if you cancel before the pickup day.\n\n' +
      '_Note: payments in this local version are simulated; no money is charged._';
  }
  if (has(text, ['fuel', 'mileage', 'km limit', 'kilometer', 'kilometre', 'excess', 'petrol policy'])) {
    return '**Mileage and fuel:**\n' +
      `- Daily mileage allowance: ${facts.mileage[0]}–${facts.mileage[1]} km depending on the car.\n` +
      `- Extra kilometres cost ${pkr(facts.excess[0])}–${pkr(facts.excess[1])} per km.\n` +
      '- Fuel is same-to-same: return the car with the fuel level you received it with.';
  }
  return null;
}

class AIAssistant {
  static async chat(userMessage) {
    const text = ` ${String(userMessage || '').toLowerCase().replace(/\s+/g, ' ').trim()} `;
    const today = todayInKarachi();
    const cars = await db.cars.list({ status: 'available' });

    // 1. Policy / how-to questions
    const info = infoReply(text, cars);
    const passengers = parsePassengers(text);
    const budget = parseBudget(text);
    const dates = parseDates(text, today);
    const namedCar = findNamedCar(text, cars);
    let category = Object.keys(CATEGORY_WORDS).find(cat => has(text, CATEGORY_WORDS[cat])) || null;
    const wantsCheap = has(text, CHEAP_WORDS);
    const wantsBig = has(text, BIG_WORDS);
    const longTrip = has(text, LONG_TRIP_WORDS);

    const range = dates ? { start: dates.start, end: addDays(dates.start, dates.days - 1) } : null;
    // Availability is looked up once per car here, so the filters below can stay simple
    const freeCarIds = new Set();
    if (range) {
      for (const car of cars) {
        try {
          if ((await BookingEngine.isCarAvailable(car.id, range.start, range.end)).available) freeCarIds.add(car.id);
        } catch (err) {
          // counts as not free
        }
      }
    }
    const isFree = car => !range || freeCarIds.has(car.id);

    // 2. Questions about one specific car ("Is the Fortuner free tomorrow?")
    if (namedCar && !passengers && !budget && !category) {
      const lines = [describeCar(namedCar)];
      if (range) {
        lines.push(isFree(namedCar)
          ? `✅ It is **available** from ${range.start} to ${range.end}.`
          : `❌ It is **already booked** for ${range.start} to ${range.end}. Try other dates or one of the alternatives below.`);
      }
      const alternatives = isFree(namedCar) ? [] : cars.filter(c => c.id !== namedCar.id && c.category === namedCar.category && isFree(c)).slice(0, 2);
      return { message: lines.join('\n\n'), recommendedCars: [namedCar, ...alternatives].map(toCard), dates: range };
    }

    const wantsRecommendation = passengers || budget || category || wantsCheap || wantsBig || longTrip || range ||
      has(text, ['car', 'gari', 'gaari', 'recommend', 'suggest', 'which', 'best', 'chahiye', 'rent']);

    if (info && !(passengers || budget || category || range)) {
      return { message: info, recommendedCars: [] };
    }

    if (!wantsRecommendation) {
      return {
        message: 'Hello! I am the **WayFare assistant**. I look at the live fleet to suggest cars. You can ask things like:\n' +
          '- *"Car for 7 people to Hyderabad this weekend"*\n' +
          '- *"Cheapest car under 6000 for 3 days"*\n' +
          '- *"Is the Fortuner available tomorrow?"*\n' +
          '- *"Mujhe kal ke liye sasti gari chahiye"*\n' +
          '- *"What documents do I need?"* or *"How do deposits work?"*',
        recommendedCars: []
      };
    }

    // 3. Recommendations from the live fleet
    const minSeats = passengers || (wantsBig ? 7 : null);
    if (!category && longTrip && !wantsCheap && !minSeats) category = 'SUV';

    const notes = [];
    let matches = cars.filter(isFree);
    if (range) notes.push(`free from ${range.start} to ${range.end}`);
    if (minSeats) {
      matches = matches.filter(c => c.seats >= minSeats);
      notes.push(`at least ${minSeats} seats`);
    }
    if (budget) {
      matches = matches.filter(c => Number(c.daily_rate) <= budget);
      notes.push(`up to ${pkr(budget)}/day`);
    }
    let categoryMiss = '';
    if (category) {
      const label = category === 'Luxury' ? 'executive/luxury car' : category;
      const inCategory = matches.filter(c => c.category === category);
      if (inCategory.length) {
        matches = inCategory;
        notes.push(category === 'Luxury' ? 'executive/luxury class' : `${category}s`);
      } else {
        const cheapestInCategory = cars.filter(c => c.category === category).sort((a, b) => a.daily_rate - b.daily_rate)[0];
        categoryMiss = `No ${label} matches all of that` +
          (cheapestInCategory ? ` (the most affordable ${label} is the ${cheapestInCategory.title} at ${pkr(cheapestInCategory.daily_rate)}/day)` : '') +
          '. Here are other cars that do fit:\n';
      }
    }

    // Smallest car that fits the group first, otherwise cheapest first (most expensive first for luxury requests)
    matches.sort((a, b) => {
      if (minSeats && a.seats !== b.seats) return a.seats - b.seats;
      if (category === 'Luxury' && !wantsCheap) return b.daily_rate - a.daily_rate;
      return a.daily_rate - b.daily_rate;
    });

    const top = matches.slice(0, 3);
    let message;
    if (top.length) {
      message = categoryMiss + `**Best matches${notes.length ? ` (${notes.join(', ')})` : ''}:**\n` +
        top.map(c => `- ${describeCar(c)}`).join('\n');
      if (longTrip) message += '\n\nFor highway trips (M-9, Coastal Highway), higher ground clearance and luggage space help; check the mileage allowance before long routes.';
    } else {
      const fallback = cars.filter(isFree).sort((a, b) => (minSeats ? b.seats - a.seats : a.daily_rate - b.daily_rate)).slice(0, 3);
      message = `Sorry, no available car matches all of that${notes.length ? ` (${notes.join(', ')})` : ''}. ` +
        (fallback.length ? `The closest options are:\n${fallback.map(c => `- ${describeCar(c)}`).join('\n')}` : 'Every car is booked for those dates; try different dates.');
      return { message: info ? `${message}\n\n${info}` : message, recommendedCars: fallback.map(toCard), dates: range };
    }

    return { message: info ? `${message}\n\n${info}` : message, recommendedCars: top.map(toCard), dates: range };
  }
}

function toCard(c) {
  return {
    id: c.id,
    title: c.title,
    category: c.category,
    daily_rate: c.daily_rate,
    seats: c.seats,
    location: c.location_area,
    image_url: c.image_url
  };
}

module.exports = AIAssistant;
