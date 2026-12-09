# WayFare: Car Rental Platform for Karachi

**Bahria University (Karachi Campus)**, Department of Computer Science
**Course:** CSC-490 Introduction to Cloud Computing (Assignment 01)
**Instructor:** Hadiqua Fazal

**Group members:** Ahsanullah Muhammad Rauf (02-134241-058) • Saniya Raza (02-134241-046) • Aiesha Asad (02-134241-008)

---

## What it is

WayFare replaces WhatsApp-and-paperwork car rental in Karachi with one web app:

- **Customers** browse verified cars, check real availability for their dates, verify their CNIC and driving licence online once, book and pay (JazzCash, Easypaisa or card), get a receipt, and cancel up to the day before pickup.
- **Fleet owners** apply to list cars. Once an admin approves them, they add and edit vehicles (with a photo), see who booked what, record when a car comes back (settling the deposit), log services, and track earnings, utilization and profit.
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
- `npm test` runs 84 automated checks against a temporary copy of the data, so it never touches your real data and can run while the server is up.
- Only one server can use the data folder at a time. If `npm start` says another WayFare server is using it, stop that one first (Ctrl+C in its terminal).

### First-time configuration

Copy `.env.example` to `.env` (the app also works without a `.env` file in development):

| Setting | What it does | Local default |
|---|---|---|
| `PORT` | Port the app listens on | `3000` |
| `HOST` | Who can reach the app. Empty means this computer only in development, and every network interface in production. Set `0.0.0.0` to open it from a phone on your Wi-Fi (with demo mode on, anyone on that network can then sign in as the demo admin) | empty |
| `JWT_SECRET` | Key that signs login sessions. **Required in production** (32+ characters); without it in development a random key is used and everyone is logged out on restart. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` | random per start |
| `DEMO_MODE` | Shows the 1-click "Try as Customer / Fleet Owner / Admin" bar. Production refuses to start with it on | `true` in development, `false` in production |
| `NODE_ENV` | Set to `production` for a public deployment (turns on the strict checks above and HSTS) | `development` |
| `TRUST_PROXY` | Number of reverse proxies in front of the app (e.g. `1` behind a load balancer) so rate limits see real client IPs | empty |
| `CORS_ORIGINS` | Extra web origins allowed to call the API. Leave empty: the app serves its own frontend | empty |
| `DATA_DIR`, `UPLOAD_DIR` | Where the JSON data and uploaded documents live (the tests point these at a temp folder) | `server/db/data`, `server/uploads` |

---

## Database (PostgreSQL / Amazon RDS)

WayFare can keep its data in two places, chosen by one setting in `.env`. The routes and frontend are the same either way: both stores have the same methods and return records of the same shape (`server/db/index.js` picks the store).

| Setting | What it does | Local default |
|---|---|---|
| `USE_POSTGRES` | `true`: data lives in PostgreSQL at `DATABASE_URL` (a local PostgreSQL, or Amazon RDS in the cloud). `false`: data lives in the JSON files in `server/db/data`, which stays as the fallback | `false` |
| `DATABASE_URL` | Where PostgreSQL is: `postgresql://USER:PASSWORD@HOST:5432/DATABASE_NAME`. Special characters in the password must be URL-encoded (`@` is `%40`); `node -e "console.log(encodeURIComponent('the-password'))"` prints the safe form | `postgresql://postgres:postgres@localhost:5432/wayfare_db` |
| `DATABASE_SSL` | Encrypts the database connection. Empty means automatic: on for `*.rds.amazonaws.com` addresses (RDS requires it), off for a local PostgreSQL | empty |
| `DATABASE_POOL_MAX` | Most database connections the app keeps open and reuses | `10` |
| `TEST_DATABASE_URL` | A separate, empty database for `npm run test:pg`. It is wiped on every run, so never point it at the real one | none |

Commands (they read `DATABASE_URL` from `.env`, so they work the same on Windows, macOS and an EC2 server, without installing the `psql` tool):

- `npm run db:migrate` creates the tables from `server/db/schema.sql`: 8 tables, their foreign keys, indexes and rules. It is safe to run again: it only adds what is missing.
- `npm run seed` with `USE_POSTGRES=true` fills PostgreSQL with the demo data (it creates the tables first if needed, and deletes everything else).
- `npm run db:import-json` copies the existing JSON data from `server/db/data` into PostgreSQL instead. It copies parents before children (users, cars, kyc, bookings, payments, maintenance, notifications, revoked_tokens) in one transaction, so if any record fails nothing is copied. It refuses a database that already has data; `npm run db:import-json -- --force` empties it first.
- `npm run test:pg` runs the automated checks against `TEST_DATABASE_URL`. The two checks that damage JSON files on purpose are skipped there.

First run on your own computer: install PostgreSQL, create two empty databases (`wayfare_db` and `wayfare_test`, e.g. in pgAdmin), set `USE_POSTGRES=true`, `DATABASE_URL` and `TEST_DATABASE_URL` in `.env`, then `npm run db:migrate`, `npm run seed` and `npm start`. The start-up banner shows `Mode: PostgreSQL`.

In the cloud the database is Amazon RDS for PostgreSQL 17 in ap-south-1 (Mumbai). Its security group lets only the EC2 app server reach port 5432, so the commands above are run on the EC2 server.

How the data stays correct:
- **Transactions.** Steps that check and then write (is the car free? then save the booking and payment) run inside `db.withTransaction`: one connection runs `BEGIN`, every query in between, then `COMMIT`, or `ROLLBACK` if anything fails, so a booking is never half-saved.
- **No double bookings.** The app checks availability inside that transaction, and the `bookings` table has an exclusion constraint that refuses two open bookings for the same car on overlapping dates, even if a request got past the app.
- **No SQL injection.** Every value goes into the SQL as a `$1, $2, ...` parameter, never as text pasted into the query.

---

## Email notifications (Amazon SES)

Every notification (booking confirmed, ID review result, car returned and deposit settled, fleet partner decision, booking cancelled by the platform) is saved in the database first, so it always appears in the user's notification bell and the admin log. `NOTIFICATION_DRIVER` decides whether emails also leave the server:

| Setting | What it does | Local default |
|---|---|---|
| `NOTIFICATION_DRIVER` | `mock`: notifications are stored only, nothing is sent (the tests use this). `aws_ses`: email notifications are also sent to the recipient's inbox through Amazon SES | `mock` |
| `AWS_SES_SENDER_EMAIL` | The "From" address. It must be a verified identity in SES | `notifications@wayfare.pk` |
| `AWS_REGION` | Region of the SES account | `ap-south-1` |

- Code: `server/services/notificationService.js` sends with `@aws-sdk/client-sesv2` (`SendEmailCommand`, plain text: the notification title is the subject, its text the body).
- No AWS keys in the code or `.env`: on EC2 the SDK uses the server's IAM role, which needs `ses:SendEmail`.
- Sending is best effort. It runs after the database transaction has committed and the request does not wait for it; if SES refuses or is slow, one line is logged (`[AWS SES] Could not email ...`) and the booking, review or return still succeeds.
- SES starts in sandbox mode: it only delivers to verified email addresses. The demo accounts use `@wayfare.pk` addresses, which cannot receive mail, so to see a real email register a customer with a verified Gmail address and book a car.
- SMS alerts (`sns_sms`) are stored only; they are not sent.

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

Then check the booking from the **Fleet Owner** side. For a booking that starts today, press **Record return** there,
enter the kilometres and any damage, and watch the deposit settlement before saving; the customer's receipt then shows it.

---

## Design

A light, minimal look inspired by Karachi's motorway signs: the search is a green overhead sign (pick-up hub → return hub, dates), cars carry their number plate, and every booking is drawn as a short route from pickup to return. Typeface: Barlow, which was modelled on road-sign lettering.

## Features

**Customers**
- Search by pickup hub and dates; only cars that are actually free are shown, and impossible dates are explained instead of silently ignored. A rental can be up to 30 days, booked up to a year ahead.
- Every calendar day counts, pickup and return day included (10 to 12 Oct is 3 days), and the car is reserved for exactly those days.
- The booking form starts with the dates you searched and checks availability live. It shows the rental fee and the refundable deposit separately, the kilometres included, and checks the wallet or card number. Pressing "Confirm" twice (or again after a dropped connection) never books twice.
- Booking cards with status (upcoming → on trip → completed, or overdue), payment details and a printable receipt.
- Cancellation online until the day before pickup (Karachi date); the payment and deposit are marked as refunded. When the car comes back, the card and receipt show any late days, extra kilometres or damage taken from the deposit, and how much of it is returned.
- **Your account** (click your name): change your name, phone number or password. Changing the password signs out your other devices; "Log out" ends the session on the server.
- Identity verification with clear states (not submitted, under review, verified, rejected *with the reason*).
- Notification bell for booking confirmations and ID decisions.
- Assistant that answers from the live fleet: seats, budget, dates and availability, in English or Roman Urdu ("mujhe kal ke liye sasti gari chahiye"). Its "Book" buttons keep the dates it checked.

**Fleet owners**
- Approval workflow: new owners can look around but can't list cars until approved.
- Add, edit and remove vehicles with full details: seats, fuel, luggage, mileage, deposit, and a photo file or link. Removing keeps the booking history.
- Bookings table with customer contact and payment reference; overdue trips are highlighted.
- **Record return** for a trip in progress: return date, kilometres, damage and notes, with a live preview of the deposit settlement (late days at the daily rate, extra kilometres at the car's rate, damage). Only a recorded return completes a trip.
- Earned vs upcoming revenue, 30-day utilization, service log, return charges and net profit.

**Admins**
- Fleet partner applications (approve, or reject with a reason).
- ID verification queue. Approval happens only in the viewer that shows the actual documents.
- Platform figures (earned volume, trips on the road, overdue and upcoming trips, reviews waiting) and the full fleet view, including recording returns.
- Notification log of every email and SMS the platform would send.

---

## Security in this version

- Passwords hashed with bcrypt; signed JWT sessions re-checked against the database on every request. Logging out ends the session on the server, and a password change ends every other session.
- A strict Content-Security-Policy, and all user content escaped before display (no script injection).
- In production the server refuses to start with a weak or example `JWT_SECRET`, with demo mode on, or while the demo accounts still use the README password.
- Input validation on every form-backed endpoint, so bad prices, statuses, dates or CNICs are rejected with a clear message.
- ID documents are stored outside the public folder. Their real file type is checked from the file's content, and only the owner or an admin can download them. Car photos get the same content check.
- Rate limits on login, sign-up, bookings, uploads and the assistant, plus a 15-minute lock on an account after 5 wrong passwords.
- One CNIC can verify only one account.
- Locally the server accepts connections from this computer only, and the seed script refuses to run in production.
- A damaged data file stops with an error instead of being overwritten, and two servers can't write the same data folder.

## Known limitations (by design for the local version)

- **Payments are simulated.** No gateway is called and no money moves; deposit refunds and amounts still owed are recorded, not paid. Only the last 4 digits are stored.
- **SMS are not sent, and emails only with `NOTIFICATION_DRIVER=aws_ses`** (see [Email notifications](#email-notifications-amazon-ses)). Every notification is stored and visible in the user's notification bell and the admin's log.
- **The assistant is rule-based** (no LLM). Amazon Bedrock is planned for the cloud phase.
- **Data lives in JSON files by default** (`server/db/data`), which is right for one local server. Set `USE_POSTGRES=true` to keep it in PostgreSQL / Amazon RDS instead (see [Database](#database-postgresql--amazon-rds)).
- Car photos in the demo data are stock images (one shows the built-in placeholder); owners can upload a photo of the actual car.
- No forgotten-password reset or email confirmation yet: both need real email (cloud phase).

---

## Project structure

```
WayFare/
├── server/
│   ├── index.js              # Express app: security headers, routes, static frontend
│   ├── config.js             # Environment settings and production safety checks
│   ├── db/
│   │   ├── index.js          # Data layer: async methods and db.withTransaction over the store
│   │   ├── json-store.js     # JSON-file data store (cached, atomic writes)
│   │   ├── postgres-store.js # PostgreSQL / Amazon RDS data store (USE_POSTGRES=true)
│   │   ├── schema.sql        # PostgreSQL tables, foreign keys, indexes and rules (npm run db:migrate)
│   │   ├── migrate.js        # Applies schema.sql (npm run db:migrate)
│   │   ├── migrate-json-to-pg.js # Copies the JSON data into PostgreSQL (npm run db:import-json)
│   │   ├── seed.js           # Resets to demo data (npm run seed)
│   │   └── data/             # Local data files
│   ├── middleware/           # Auth/roles, uploads, rate limits, error handler
│   ├── routes/               # auth, cars, bookings, kyc, fleet, admin, ai, notifications
│   ├── services/             # bookingEngine (availability, lifecycle, returns), aiAssistant, dates, validation, notifications, startupChecks
│   └── uploads/              # Uploaded ID documents (never public) and car photos (served via /api/cars/:id/photo)
├── public/                   # Frontend (plain HTML/CSS/JS, no build step)
│   ├── index.html
│   ├── css/styles.css
│   └── js/                   # api, auth, app (router), cars, booking, kyc, notifications, ownerDashboard, adminDashboard, aiChat
└── tests/api.test.js         # 84 integration checks on an isolated temp database
```
