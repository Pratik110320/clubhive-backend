# ClubHive backend

Express 5 REST API for a single college. MongoDB stores accounts, sessions, club assignments, event approvals, bookings, attendance, and student activities. The original `GET /` endpoint remains available before database setup.

## Run locally or connect a hosted database

Use Node.js 22 or later and a MongoDB Atlas cluster or local MongoDB replica set. For local development with a replica set, a URI can look like `mongodb://127.0.0.1:27017/?replicaSet=rs0`.

```bash
npm ci
cp .env.example .env
```

Set `MONGODB_URI` in `.env` to the Atlas driver connection string and set `MONGODB_DB` to the database name. The default is `clubhive`. The database user needs permission to create collections and indexes in that database. For Atlas, allow your server’s IP address in the project’s network access settings. Set `CLIENT_ORIGINS` to the comma-separated, exact browser origins for your frontend. Local development defaults to port 3000 and the example allows Vite on port 5173.

```bash
npm run migrate
npm start
```

`npm run migrate` initializes collections, validators, indexes, and the fixed venue list. It can be repeated on an initialized database. `GET /api/ready` checks for the database setup marker. `GET /api/config` returns the campus time zone. The API accepts timestamps with an explicit offset, stores them as BSON dates, and returns ISO UTC timestamps. Use the campus time zone to display them. The default is `Asia/Kolkata`.

### Choose how to initialize accounts

For a new college installation, set `ADMIN_NAME`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` in your environment or local `.env`, then run `npm run admin` once to create the first faculty admin. Remove the bootstrap password from the environment after setup. The admin can create clubs and coordinator accounts, and assign coordinators to clubs. Students sign up directly. Passwords must contain 10–256 characters.

For a demo, run `npm run seed` after migration on an empty database, with `DEMO_PASSWORD` set to a password of your choice. This initializes two clubs, sample events and four accounts that share that password. Repeating the command preserves the demo data.

| Role | Demo email |
| --- | --- |
| Faculty admin | `faculty@clubhive.test` |
| Coding Club coordinator | `coding@clubhive.test` |
| Photography Club coordinator | `photo@clubhive.test` |
| Student | `student@clubhive.test` |

The faculty review queue starts with a 2–3 p.m. Coding Club workshop and a 2:30–3:30 p.m. Photography Club event in Seminar Hall, seven days after seeding in campus time. Approve the first, try the second, and inspect the booking in the 409 response. The Photography coordinator can move the second to 3–4 p.m. and resubmit it. The student can register for either approved event. A separate welcome meetup has already started at seed time and has a confirmed demo student for the attendance demonstration.

## Browser integration

Use JSON request bodies and `credentials: 'include'` for browser requests, including login. The server issues an HTTP-only cookie backed by a MongoDB session with a seven-day lifetime. Signup creates a student session. Login rotates the session token and logout revokes it. Set `NODE_ENV=production` for secure cookies on HTTPS. If the frontend and API are on different sites, also set `COOKIE_SAME_SITE=none` and list the frontend origin in `CLIENT_ORIGINS`.

```js
const response = await fetch('http://localhost:3000/api/auth/login', {
  method: 'POST',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password })
});
const account = await response.json();
```

All routes below use the `/api` prefix. IDs are integers. Successful creates usually return 201 and the created record. Lists return JSON arrays. Errors have an `error` message and may include `details`. The API returns 400 for invalid input, 401 for a missing session, 403 for insufficient permissions, 404 for a missing record, and 409 for conflicts or invalid state changes.

### Accounts and clubs

| Method and path | Access | Purpose or JSON body |
| --- | --- | --- |
| POST /auth/signup | Public | `name, email, password` |
| POST /auth/login | Public | `email, password` |
| GET /auth/me · POST /auth/logout | Session | Read the account or end its session |
| GET /clubs · GET /clubs/:id | Public | Directory and profile. Filter the list with `?category=Arts` |
| POST /clubs | Admin | `name, description, category` |
| POST /coordinators · GET /coordinators | Admin | Create with `name, email, password`, or list available coordinators |
| POST /clubs/:id/coordinators · GET /clubs/:id/coordinators | Admin | Assign with `user_id`, or list assignments |
| DELETE /clubs/:id/coordinators/:user | Admin | Remove a club assignment |
| GET /me/clubs | Coordinator | Assigned clubs |
| POST /clubs/:id/memberships · GET /me/memberships | Student | Apply and track the decision |
| GET /clubs/:id/memberships | Assigned coordinator | Member roster. Filter by `status=pending`, `approved` or `rejected` |
| PATCH /memberships/:id | Assigned coordinator | Set `status` to `approved` or `rejected` |

### Event approval and registration

| Method and path | Access | Purpose or JSON body |
| --- | --- | --- |
| GET /venues | Public | Fixed venue list |
| POST /events | Assigned coordinator | Create a draft using the body below |
| PATCH /events/:id | Assigned coordinator | Send changed event fields. Editing an approved event sends it back to draft |
| POST /events/:id/submit | Assigned coordinator | Submit a draft or returned event |
| GET /manage/events | Faculty or coordinator | Faculty sees all clubs. Coordinators see their clubs. Use `?status=pending` for the review queue |
| GET /events/:id/conflicts | Faculty or assigned coordinator | Inspect overlapping approved venue bookings |
| POST /events/:id/review | Faculty | `{"decision":"approve"}` or `{"decision":"return","reason":"Choose another venue"}` |
| POST /events/:id/cancel | Faculty or assigned coordinator | Cancel, release bookings, and mark registrations and shifts cancelled |
| GET /events · GET /events/:id | Public for approved events | Calendar of upcoming and ongoing events. Filter by `club_id`. Includes venue, co-hosts, confirmed and waitlisted counts, seats left, and reserved seats remaining |
| POST /events/:id/registrations | Student | Send `{}` to take a seat or join the waitlist. After a personal clash warning, send `{"allow_clash":true}` to continue |
| DELETE /events/:id/registrations/me | Student | Cancel before the event starts |
| GET /me/registrations | Student | Personal bookings, waitlist states and event changes |
| GET /events/:id/registrations | Assigned coordinator | Event roster with registration IDs |
| PATCH /registrations/:id/attendance | Assigned coordinator | Send `{}` to check in one confirmed student once the event starts |
| GET /me/history | Student | Personal attendance history |
| GET /me/passport · GET /me/passport/print | Student | Semester counts by club and attended events. The print endpoint returns printable HTML. Optional `?year=2027&half=1` uses January–June, half 2 uses July–December |

This example uses IDs from the club and venue lists and a future campus date.

```json
{
  "club_id": 1,
  "title": "Web workshop",
  "description": "Build an Express API",
  "venue_id": 1,
  "starts_at": "2027-08-12T14:00:00+05:30",
  "ends_at": "2027-08-12T15:00:00+05:30",
  "capacity": 30,
  "reserved_seats": 5
}
```

Faculty approval locks the venue and checks overlapping times in the same transaction. An event may start exactly when another ends. A conflicting approval returns `details.conflicts` with the existing event's title and times. A personal schedule clash uses the same response field and allows explicit student consent across venues.

Registration is open to all students for an approved event until its start. Each student has one registration document per event. The event lock serializes seating, cancellation, and promotion. First-timer eligibility uses attendance at the host club's events. While seats are reserved, returning students can wait and eligible newcomers can take protected seats. Unused reservations open 24 hours before the start. Cancellation promotes the earliest eligible waiting student in the same transaction. A once-per-minute sweep handles timed releases and newly eligible waitlisted registrations while the server is running. A waitlisted student who develops a new clash can confirm it on the same registration endpoint.

### Collaboration, demand, handover, volunteering and lending

| Method and path | Access | Purpose or JSON body |
| --- | --- | --- |
| GET /clubs/:id/offers · POST /clubs/:id/offers | Public read, assigned coordinator write | List or offer a `skill`, such as `event photography` |
| POST /events/:id/needs | Assigned coordinator | Request a `skill` for an event |
| GET /collaborations/matches | Coordinator | Match normalized skill names across clubs and see both acceptance states |
| POST /collaborations/accept | Coordinator | `need_id, partner_id, side` with side `host` or `partner`. Both clubs must accept for the calendar to list the co-host |
| GET /demands · POST /demands | Signed-in read, student write | Read vote totals, personal votes, claim and scheduling progress. Create with `title, description`. The proposer casts the first vote |
| POST /demands/:id/votes · DELETE /demands/:id/votes | Student | Cast or withdraw a vote |
| POST /demands/:id/claim | Assigned coordinator | Claim for `club_id` |
| POST /demands/:id/event | Claiming club's coordinator | Convert once using draft fields. The club comes from the demand. The title and description default to the demand fields. Voters see the scheduled event after approval |
| GET /clubs/:id/handover · POST /clubs/:id/handover | Assigned coordinator | Shared checklist, contacts and event notes. Create with `kind` (`task`, `contact`, or `note`), `body`, and optional `event_id` |
| PATCH /handover/:id | Assigned coordinator | Update `body` or set a task's `done` flag |
| POST /events/:id/shifts · GET /events/:id/shifts | Assigned coordinator | Create with `title, location, starts_at, ends_at, slots`, or list shifts including cancelled ones |
| DELETE /shifts/:id | Assigned coordinator | Cancel the shift. Applicants can see its status |
| GET /shifts | Public | Browse upcoming shifts for approved events, optionally by `event_id` |
| POST /shifts/:id/applications · GET /me/shifts | Student | Apply to a shift and see decisions, times, and locations |
| GET /shifts/:id/applications · PATCH /applications/:id | Assigned coordinator | List applicants or set `status` to `accepted` or `rejected`. Accepted count is limited by the shift's slots |
| POST /resources · GET /resources | Coordinator | List equipment or create an item with `owner_club_id, name` for an assigned club |
| POST /events/:id/loans · GET /loans | Coordinator | Request a `resource_id` for an assigned club's event, or see requests involving your clubs |
| PATCH /loans/:id | Owner club's coordinator | Set `status` to `approved` or `rejected`, then track `picked_up` and `returned`. The requesting coordinator may set `cancelled` before pickup |

A resource represents one lendable item. Loan approval locks the item and checks the approved event's time window. Back-to-back bookings are allowed. A second pickup requires the previous item checkout to be returned. Revising an approved event sends its approved loans back for review. Existing student bookings follow the event through review and their owners can see its current status in their bookings.

## MongoDB data model

| Area | Design |
| --- | --- |
| Calendar and booking | Events store the host, venue, and accepted co-host display names alongside booking counters. Compound indexes support the review queue and venue overlaps. Partial indexes cover the approved calendar and events with waiting students. |
| Registration and attendance | Separate registration documents grow with participation. A unique event–student index prevents duplicates, the queue index orders waiting students, and partial attendance indexes support first-timer eligibility and semester passports. |
| Membership and coordination | Coordinator assignments are embedded in club documents and indexed for access checks. Memberships use a unique club–student index and a separate student history index. |
| Borrowing and volunteering | Loans and applications have unique compound indexes to prevent duplicates. Equipment conflict queries use the resource, status, and booking time. Shift documents keep a count of accepted volunteers. |
| Voting and sessions | Votes have a deterministic key per student and demand. Each demand keeps its vote count for sorting. Sessions store a token hash and use a TTL index on the expiry date. |

MongoDB transactions keep counters and related documents consistent. Venue approval and equipment pickup or approval update the shared venue or resource document before checking for overlapping bookings. This makes simultaneous requests compete for the same document so MongoDB can retry the losing transaction. Numeric IDs keep the existing API contract. Each collection allocates its IDs through its own atomic counter, so retries can leave gaps.

## Integration tests

Run `npm test` with `mongod` on the path. The suite creates a temporary single-node replica set bound to localhost and removes it at the end. Alternatively, set `TEST_MONGODB_URI` to a dedicated replica set where the test user may create and drop a test database. The suite uses a randomly named database. Tests cover role access, concurrent approvals and registrations, event revision, attendance, reserved seats, waitlist promotion, cross-club collaboration, demand, volunteering, handover, and equipment lending.
