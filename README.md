# WayFare: Car Rental Platform for Karachi

**Bahria University (Karachi Campus)**, Department of Computer Science
**Course:** CSC-490 Introduction to Cloud Computing (Assignment 01)
**Instructor:** Hadiqua Fazal

**Group members:** Ahsanullah Muhammad Rauf (02-134241-058) • Saniya Raza (02-134241-046) • Aiesha Asad (02-134241-008)

---

## What it is

WayFare replaces WhatsApp-and-paperwork car rental in Karachi with one web app:

- **Customers** browse verified cars, check real availability for their dates, verify their CNIC and driving licence online once, book and pay (JazzCash, Easypaisa or card), get a receipt, and cancel up to the day before pickup.
- **Fleet owners** apply to list cars. Once an admin approves them, they add and edit vehicles, see who booked what, log services, and track earnings, utilization and profit.
- **Admins** approve fleet partners, review identity documents (viewing the actual uploaded images), and see platform-wide figures and the notification log.

The app runs fully on your own computer with no database server or cloud account. AWS hosting is planned for a later phase.

---

## Quick start (macOS and Windows)

You need **Node.js 18 or newer** (includes npm). Everything is plain JavaScript: no Python, Visual Studio build tools or database install needed.

```bash
npm install
```

```bash
npm run seed
```

```bash
npm start
```

Then open **http://localhost:3000**.

- `npm run seed` resets the app to the demo data (it deletes everything created through the app). Run it once before the first start, and whenever you want a clean slate.
- `npm run dev` starts the server and restarts it automatically when you edit server files.
- `npm test` runs 55 automated checks against a temporary copy of the data, so it never touches your real data and can run while the server is up.

### First-time configuration

Copy `.env.example` to `.env` (the app also works without a `.env` file in development):

| Setting | What it does | Local default |
|---|---|---|
| `PORT` | Port the app listens on | `3000` |
| `HOST` | Who can reach the app. Empty means this computer only in development, and every network interface in production. Set `0.0.0.0` to open it from a phone on your Wi-Fi (with demo mode on, anyone on that network can then sign in as the demo admin) | empty |
| `JWT_SECRET` | Key that signs login sessions. **Required in production** (32+ characters); without it in development a random key is used and everyone is logged out on restart. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` | random per start |
| `DEMO_MODE` | Shows the 1-click "Try as Customer / Fleet Owner / Admin" bar | `true` in development, `false` in production |
| `NODE_ENV` | Set to `production` for a public deployment (turns on the strict checks above and HSTS) | `development` |
| `TRUST_PROXY` | Number of reverse proxies in front of the app (e.g. `1` behind a load balancer) so rate limits see real client IPs | empty |
| `CORS_ORIGINS` | Extra web origins allowed to call the API. Leave empty: the app serves its own frontend | empty |
| `DATA_DIR`, `UPLOAD_DIR` | Where the JSON data and uploaded documents live (the tests point these at a temp folder) | `server/db/data`, `server/uploads` |

---

## Demo accounts

With `DEMO_MODE` on, use the **Try as** bar at the top to switch instantly. You can also sign in normally:

| Persona | Email | Password |
|---|---|---|
| Customer (ID verified) | `ahsan@wayfare.pk` | `password123` |
| Customer (ID check pending) | `saniya@wayfare.pk` | `password123` |
| Fleet owner (approved) | `owner@karachimotors.pk` | `password123` |
| Platform admin | `admin@wayfare.pk` | `password123` |

New accounts created through **Sign in → Create account** start unverified (customers) or pending approval (fleet owners), exactly like real users.

**Try the full journey:**
1. Create a customer account.
2. Upload ID documents.
3. Switch to **Admin** and review them in the document viewer.
4. Approve them.
5. Sign back in as the customer and book a car.
6. Open the receipt.

Then check the booking from the **Fleet Owner** side.

---

## Design

A light, minimal look inspired by Karachi's motorway signs: the search is a green overhead sign (pick-up hub → return hub, dates), cars carry their number plate, and every booking is drawn as a short route from pickup to return. Typeface: Barlow, which was modelled on road-sign lettering.

## Features

**Customers**
- Search by pickup hub and dates; only cars that are actually free are shown, and impossible dates are explained instead of silently ignored. A rental can be up to 30 days, booked up to a year ahead.
- The booking form starts with the dates you searched and checks availability live. It shows the rental fee and the refundable deposit separately, and checks the wallet or card number.
- Booking cards with status (upcoming → on trip → completed), payment details and a printable receipt.
- Cancellation online until the day before pickup (Karachi date); the payment and deposit are marked as refunded. After a completed trip the deposit is recorded as refunded and the rental stays paid.
- Identity verification with clear states (not submitted, under review, verified, rejected *with the reason*).
- Notification bell for booking confirmations and ID decisions.
- Assistant that answers from the live fleet: seats, budget, dates and availability, in English or Roman Urdu ("mujhe kal ke liye sasti gari chahiye"). Its "Book" buttons keep the dates it checked.

**Fleet owners**
- Approval workflow: new owners can look around but can't list cars until approved.
- Add, edit and remove vehicles with full details: seats, fuel, luggage, mileage, deposit and photo URL. Removing keeps the booking history.
- Bookings table with customer contact and payment reference.
- Earned vs upcoming revenue, 30-day utilization, service log and net profit.

**Admins**
- Fleet partner applications (approve, or reject with a reason).
- ID verification queue. Approval happens only in the viewer that shows the actual documents.
- Platform figures (earned volume, trips on the road, upcoming trips, reviews waiting) and the full fleet view.
- Notification log of every email and SMS the platform would send.

---

## Security in this version

- Passwords hashed with bcrypt; signed JWT sessions re-checked against the database on every request.
- A strict Content-Security-Policy, and all user content escaped before display (no script injection).
- In production the server refuses to start with a weak or example `JWT_SECRET`, and demo mode is off by default.
- Input validation on every form-backed endpoint, so bad prices, statuses, dates or CNICs are rejected with a clear message.
- ID documents are stored outside the public folder. Their real file type is checked from the file's content, and only the owner or an admin can download them.
- Rate limits on login, sign-up, bookings, uploads and the assistant, plus a 15-minute lock on an account after 5 wrong passwords.
- One CNIC can verify only one account.
- Locally the server accepts connections from this computer only, and the seed script refuses to run in production.
- A damaged data file stops with an error instead of being overwritten.

## Known limitations (by design for the local version)

- **Payments are simulated.** No gateway is called and no money moves. Only the last 4 digits are stored.
- **Emails and SMS are not sent.** They are stored and visible in the user's notification bell and the admin's log.
- **The assistant is rule-based** (no LLM). Amazon Bedrock is planned for the cloud phase.
- **Data lives in JSON files** (`server/db/data`), which is right for one local server. PostgreSQL / Amazon RDS is planned for the cloud phase, and `USE_POSTGRES` does nothing yet.
- Car photos in the demo data are stock images, so owners should set a photo URL of the actual car.

---

## Project structure

```
Antigravity-Project/
├── server/
│   ├── index.js              # Express app: security headers, routes, static frontend
│   ├── config.js             # Environment settings and production safety checks
│   ├── db/
│   │   ├── index.js          # JSON-file data store (cached, atomic writes)
│   │   ├── seed.js           # Resets to demo data (npm run seed)
│   │   ├── schema.sql        # Draft PostgreSQL schema for the cloud phase
│   │   └── data/             # Local data files
│   ├── middleware/           # Auth/roles, uploads, rate limits, error handler
│   ├── routes/               # auth, cars, bookings, kyc, fleet, admin, ai, notifications
│   ├── services/             # bookingEngine (availability + lifecycle), aiAssistant, dates, validation, notifications
│   └── uploads/              # Uploaded ID documents (not publicly served)
├── public/                   # Frontend (plain HTML/CSS/JS, no build step)
│   ├── index.html
│   ├── css/styles.css
│   └── js/                   # api, auth, app (router), cars, booking, kyc, notifications, ownerDashboard, adminDashboard, aiChat
└── tests/api.test.js         # 55 integration checks on an isolated temp database
```
