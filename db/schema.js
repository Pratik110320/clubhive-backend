// Unbounded relationships live in separate collections. Numeric _id values preserve the HTTP contract.
const index = (key, options = {}) => ({ key, ...options });
const unique = (key) => index(key, { unique: true });
const integer = 'int',
  date = 'date',
  string = 'string',
  bool = 'bool';
const choice = (...values) => ({ enum: values });
const positive = { bsonType: integer, minimum: 1 };
const nonnegative = { bsonType: integer, minimum: 0 };
const model = (fields, indexes = [], expressions = []) => {
  const properties = Object.fromEntries(
    Object.entries(fields).map(([name, type]) => [
      name,
      typeof type === 'string' ? { bsonType: type } : type,
    ]),
  );
  const schema = { $jsonSchema: { bsonType: 'object', required: Object.keys(fields), properties } };
  return {
    validator: expressions.length ? { $and: [schema, ...expressions.map(($expr) => ({ $expr }))] } : schema,
    indexes,
    sequence: fields._id === integer,
  };
};
const schema = {
  users: model(
    {
      _id: integer,
      name: string,
      email: string,
      password_hash: string,
      role: choice('admin', 'student', 'coordinator'),
    },
    [unique({ email: 1 }), index({ role: 1, name: 1 })],
  ),
  sessions: model({ _id: string, user_id: integer, expires_at: date }, [
    index({ expires_at: 1 }, { expireAfterSeconds: 0 }),
  ]),
  clubs: model(
    {
      _id: integer,
      name: string,
      category: string,
      category_key: string,
      description: string,
      coordinators: { bsonType: 'array', items: { bsonType: integer }, uniqueItems: true },
    },
    [unique({ name: 1 }), index({ category_key: 1, name: 1 }), index({ coordinators: 1 })],
  ),
  venues: model({ _id: integer, name: string }, [unique({ name: 1 })]),
  memberships: model(
    {
      _id: integer,
      club_id: integer,
      student_id: integer,
      status: choice('pending', 'approved', 'rejected'),
    },
    [
      unique({ club_id: 1, student_id: 1 }),
      index({ student_id: 1, _id: -1 }),
      index({ club_id: 1, status: 1, _id: 1 }),
    ],
  ),
  events: model(
    {
      _id: integer,
      club_id: integer,
      venue_id: integer,
      title: string,
      description: string,
      starts_at: date,
      ends_at: date,
      capacity: positive,
      reserved_seats: nonnegative,
      confirmed: nonnegative,
      waitlisted: nonnegative,
      newcomers: nonnegative,
      status: choice('draft', 'pending', 'returned', 'approved', 'cancelled'),
    },
    [
      index({ status: 1, starts_at: 1, _id: 1 }),
      index({ ends_at: 1 }, { name: 'upcoming_calendar', partialFilterExpression: { status: 'approved' } }),
      index({ club_id: 1, status: 1, starts_at: 1 }),
      index({ venue_id: 1, ends_at: 1, starts_at: 1 }, { partialFilterExpression: { status: 'approved' } }),
      index(
        { starts_at: 1 },
        { name: 'waiting_events', partialFilterExpression: { status: 'approved', waitlisted: { $gt: 0 } } },
      ),
    ],
    [
      { $gt: ['$ends_at', '$starts_at'] },
      { $lte: ['$reserved_seats', '$capacity'] },
      { $lte: ['$confirmed', '$capacity'] },
      { $lte: ['$newcomers', '$confirmed'] },
    ],
  ),
  registrations: model(
    {
      _id: integer,
      event_id: integer,
      club_id: integer,
      student_id: integer,
      status: choice('confirmed', 'waitlisted', 'cancelled'),
      queued_at: date,
      first_timer: bool,
      allow_clash: bool,
    },
    [
      unique({ event_id: 1, student_id: 1 }),
      index({ event_id: 1, status: 1, queued_at: 1, _id: 1 }),
      index({ student_id: 1, status: 1, event_id: 1 }),
      index(
        { student_id: 1, 'attendance.starts_at': 1 },
        { partialFilterExpression: { attended_at: { $type: 'date' } } },
      ),
      index(
        { student_id: 1, club_id: 1, attended_at: 1 },
        { partialFilterExpression: { attended_at: { $type: 'date' } } },
      ),
    ],
  ),
  handover: model(
    {
      _id: integer,
      club_id: integer,
      kind: choice('task', 'contact', 'note'),
      body: string,
      author_id: integer,
      done: bool,
      created_at: date,
    },
    [index({ club_id: 1, _id: -1 })],
  ),
  offers: model({ _id: integer, club_id: integer, skill: string }, [
    unique({ club_id: 1, skill: 1 }),
    index({ skill: 1, club_id: 1 }),
  ]),
  needs: model({ _id: integer, event_id: integer, skill: string }, [
    unique({ event_id: 1, skill: 1 }),
    index({ skill: 1 }),
    index({ club_id: 1 }),
  ]),
  collaborations: model(
    { _id: integer, need_id: integer, partner_id: integer, host_accepted: bool, partner_accepted: bool },
    [unique({ need_id: 1, partner_id: 1 })],
  ),
  demands: model(
    {
      _id: integer,
      student_id: integer,
      title: string,
      description: string,
      votes: nonnegative,
      created_at: date,
    },
    [index({ votes: -1, _id: 1 })],
  ),
  votes: model({ _id: string, demand_id: integer, student_id: integer }, [
    index({ student_id: 1, demand_id: 1 }),
  ]),
  shifts: model(
    {
      _id: integer,
      event_id: integer,
      title: string,
      location: string,
      starts_at: date,
      ends_at: date,
      slots: positive,
      accepted: nonnegative,
      cancelled: bool,
    },
    [index({ event_id: 1, starts_at: 1 }), index({ cancelled: 1, starts_at: 1 })],
    [{ $lte: ['$accepted', '$slots'] }, { $gt: ['$ends_at', '$starts_at'] }],
  ),
  applications: model(
    {
      _id: integer,
      shift_id: integer,
      student_id: integer,
      status: choice('pending', 'accepted', 'rejected'),
    },
    [unique({ shift_id: 1, student_id: 1 }), index({ student_id: 1 })],
  ),
  resources: model({ _id: integer, owner_club_id: integer, name: string }, [
    unique({ owner_club_id: 1, name: 1 }),
  ]),
  loans: model(
    {
      _id: integer,
      event_id: integer,
      resource_id: integer,
      club_id: integer,
      owner_club_id: integer,
      status: choice('requested', 'approved', 'rejected', 'picked_up', 'returned', 'cancelled'),
    },
    [
      unique({ event_id: 1, resource_id: 1 }),
      index({ resource_id: 1, status: 1, ends_at: 1, starts_at: 1 }),
      index({ club_id: 1 }),
      index({ owner_club_id: 1 }),
    ],
  ),
  counters: model({ _id: string, value: integer }),
  settings: model({ _id: string }),
};
module.exports = schema;
