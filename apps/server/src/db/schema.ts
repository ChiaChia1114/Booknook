import { invisibleCodePoints } from '@athena-sky/shared';
import { storedIso } from '../lib/util';
import { storedAuthBox } from '../airspace/auth-box';

/**
 * Migration 12's characters that show nothing (kept as released): white space, control and format characters (zero
 * width space and joiners, byte order mark, soft hyphen, directional marks), Hangul fillers,
 * the blank Braille pattern, combining grapheme joiner and variation selectors.
 */
const V12_INVISIBLE: readonly number[] = [
  ...[0x0, 0x1, 0x2, 0x3, 0x4, 0x5, 0x6, 0x7, 0x8, 0x9, 0xa, 0xb, 0xc, 0xd, 0xe, 0xf, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x7f],
  ...Array.from({ length: 0x21 }, (_, i) => 0x80 + i), // C1 controls and no-break space (0x80–0xa0)
  0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x1680, 0x17b4, 0x17b5, 0x180e,
  ...Array.from({ length: 0x10 }, (_, i) => 0x2000 + i), // en quad … right-to-left mark
  0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x202f, 0x205f,
  ...Array.from({ length: 0x10 }, (_, i) => 0x2060 + i).filter((cp) => cp !== 0x2065), // word joiner … nominal digit shapes
  0x2800, 0x3000, 0x3164,
  ...Array.from({ length: 0x10 }, (_, i) => 0xfe00 + i), // variation selectors
  0xfeff, 0xffa0, 0xfff9, 0xfffa, 0xfffb,
];

/** SQLite expression of a set of characters (to trim names with; char() takes up to 100 arguments here). */
const sqlChars = (codePoints: readonly number[]) => {
  const cps = codePoints.filter((cp) => cp > 0);
  const parts: string[] = [];
  for (let i = 0; i < cps.length; i += 100) parts.push(`char(${cps.slice(i, i + 100).join(', ')})`);
  return parts.join(' || ');
};
const INVISIBLE = sqlChars(V12_INVISIBLE);
/** Every character names are cleaned of (`cleanName`). */
const INVISIBLE_ALL = sqlChars(invisibleCodePoints());

/** Ordered schema migrations. Never edit a released migration – append a new one. */
/**
 * A migration: SQL – or, where what earlier releases stored must be read as they wrote it, a
 * function given the database (in the migration's transaction).
 */
/**
 * The R*Tree entry (`public_reservations`, migration 28) of an approved public reservation – `t` its
 * row (`a`, or a trigger's NEW): its rowid; the box of its volume (none known: everywhere); the hours
 * of its window since 1970 (a time that cannot be read: the whole of time) – rounded outward by the
 * R*Tree, which keeps 32-bit floats – and, as they are, its start and end; the points of its volume
 * and the characters of its JSON, as the volume has them (what the map writes of it).
 */
export const PUBLIC_RESERVATION_ENTRY = (t: string): string => {
  const hours = (c: string, none: number) => `COALESCE((julianday(${t}.${c}) - 2440587.5) * 24, ${none})`;
  const lo = (min: string, max: string, a: number, b: number) => `MIN(COALESCE(${t}.${min}, ${a}), COALESCE(${t}.${max}, ${b}))`;
  const hi = (min: string, max: string, a: number, b: number) => `MAX(COALESCE(${t}.${min}, ${a}), COALESCE(${t}.${max}, ${b}))`;
  return `${t}.rowid, ${lo('min_lon', 'max_lon', -180, 180)}, ${hi('min_lon', 'max_lon', -180, 180)}, ${lo('min_lat', 'max_lat', -90, 90)}, ${hi('min_lat', 'max_lat', -90, 90)},
    MIN(${hours('start_at', -1e8)}, ${hours('end_at', 1e8)}), MAX(${hours('start_at', -1e8)}, ${hours('end_at', 1e8)}), ${t}.start_at, ${t}.end_at,
    MAX(1, CASE WHEN json_valid(${t}.geometry) THEN COALESCE(json_array_length(${t}.geometry, '$.line'), 1) ELSE 1 END), length(${t}.geometry)`;
};

export type Migration = string | ((db: MigrationDb) => void);
export interface MigrationDb {
  all<T = Record<string, unknown>>(sql: string, ...params: (string | number | null)[]): T[];
  run(sql: string, ...params: (string | number | null)[]): { changes: number };
  exec(sql: string): void;
}

export const MIGRATIONS: Migration[] = [
  /* 1: initial schema */ `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE organisations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  settings TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE memberships (
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  pilot_license TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX memberships_user ON memberships(user_id);

CREATE TABLE invitations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  email TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT
);
CREATE INDEX invitations_org ON invitations(org_id);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id TEXT REFERENCES organisations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT
);

CREATE TABLE fleets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX fleets_org ON fleets(org_id);

CREATE TABLE drones (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  fleet_id TEXT REFERENCES fleets(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  serial TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  link_key_hash TEXT NOT NULL UNIQUE,
  link_key_prefix TEXT NOT NULL,
  firmware_version TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  last_lat REAL,
  last_lon REAL,
  last_alt REAL
);
CREATE INDEX drones_org ON drones(org_id);

CREATE TABLE missions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL,
  terrain TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX missions_org ON missions(org_id);

CREATE TABLE flights (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  drone_id TEXT NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  pilot_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  mission_id TEXT REFERENCES missions(id) ON DELETE SET NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_s REAL NOT NULL DEFAULT 0,
  distance_m REAL NOT NULL DEFAULT 0,
  max_alt_m REAL NOT NULL DEFAULT 0,
  max_speed_ms REAL NOT NULL DEFAULT 0,
  battery_start REAL,
  battery_end REAL,
  start_lat REAL,
  start_lon REAL,
  end_lat REAL,
  end_lon REAL,
  takeoff_alt_msl REAL,
  health_score REAL,
  compliance TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX flights_org_started ON flights(org_id, started_at);
CREATE INDEX flights_drone ON flights(drone_id, started_at);
CREATE INDEX flights_pilot ON flights(pilot_id);

CREATE TABLE flight_samples (
  flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE CASCADE,
  t INTEGER NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  alt_msl REAL NOT NULL,
  alt_rel REAL NOT NULL,
  ground_speed REAL,
  climb_rate REAL,
  heading REAL,
  roll REAL,
  pitch REAL,
  yaw REAL,
  battery_pct REAL,
  voltage REAL,
  current REAL,
  satellites INTEGER,
  hdop REAL,
  mode TEXT,
  armed INTEGER,
  vibration REAL,
  motors TEXT
);
CREATE INDEX flight_samples_flight ON flight_samples(flight_id, t);

CREATE TABLE flight_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE CASCADE,
  t INTEGER NOT NULL,
  level TEXT NOT NULL,
  code TEXT,
  message TEXT NOT NULL
);
CREATE INDEX flight_events_flight ON flight_events(flight_id, t);

CREATE TABLE flight_files (
  id TEXT PRIMARY KEY,
  flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX flight_files_flight ON flight_files(flight_id);

CREATE TABLE flight_analyses (
  flight_id TEXT PRIMARY KEY REFERENCES flights(id) ON DELETE CASCADE,
  score REAL NOT NULL,
  findings TEXT NOT NULL,
  metrics TEXT NOT NULL,
  computed_at TEXT NOT NULL
);

CREATE TABLE payload_records (
  id TEXT PRIMARY KEY,
  flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE CASCADE,
  t INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX payload_records_flight ON payload_records(flight_id, t);

CREATE TABLE payload_images (
  id TEXT PRIMARY KEY,
  flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  captured_at TEXT,
  lat REAL,
  lon REAL,
  alt_msl REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX payload_images_flight ON payload_images(flight_id);

CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  drone_id TEXT NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  pilot_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  planned_at TEXT NOT NULL,
  status TEXT NOT NULL,
  flight_id TEXT REFERENCES flights(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX schedules_drone ON schedules(drone_id, planned_at);
CREATE INDEX schedules_org ON schedules(org_id, planned_at);

CREATE TABLE airspace_zones (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  geometry TEXT NOT NULL,
  floor_m REAL NOT NULL,
  ceiling_m REAL NOT NULL,
  active_from TEXT,
  active_to TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX airspace_zones_org ON airspace_zones(org_id);

CREATE TABLE authorizations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  reference TEXT NOT NULL UNIQUE,
  geometry TEXT NOT NULL,
  max_alt_m REAL NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  status TEXT NOT NULL,
  drone_id TEXT REFERENCES drones(id) ON DELETE SET NULL,
  mission_id TEXT REFERENCES missions(id) ON DELETE SET NULL,
  requested_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  conflicts TEXT NOT NULL DEFAULT '[]',
  decision_reason TEXT,
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_at TEXT,
  is_public INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX authorizations_window ON authorizations(status, start_at, end_at);
CREATE INDEX authorizations_org ON authorizations(org_id, created_at);

CREATE TABLE firmware_packages (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE firmware_updates (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  drone_id TEXT NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  package_id TEXT NOT NULL REFERENCES firmware_packages(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  error TEXT,
  download_token_hash TEXT,
  requested_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX firmware_updates_drone ON firmware_updates(drone_id, status);

CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_status INTEGER,
  last_delivery_at TEXT
);
CREATE INDEX webhooks_org ON webhooks(org_id);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  payload TEXT NOT NULL,
  status_code INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX webhook_deliveries_hook ON webhook_deliveries(webhook_id, created_at);
CREATE INDEX webhook_deliveries_pending ON webhook_deliveries(delivered, next_attempt_at);

CREATE TABLE integrations (
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  config TEXT NOT NULL,
  secret TEXT,
  last_export_at TEXT,
  last_status TEXT,
  PRIMARY KEY (org_id, kind)
);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX audit_org ON audit_log(org_id, created_at);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
  /* 2: airframe model of each drone (flight-physics simulation) */ `
ALTER TABLE drones ADD COLUMN airframe_id TEXT;
`,
  // 3: swarm operations and the notification centre (UTM monitoring, drone and swarm alerts).
  `
CREATE TABLE swarm_operations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  base_mission_id TEXT REFERENCES missions(id) ON DELETE SET NULL,
  options TEXT NOT NULL,
  members TEXT NOT NULL,
  state TEXT NOT NULL,
  message TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_swarm_org ON swarm_operations(org_id, created_at);
ALTER TABLE missions ADD COLUMN swarm_id TEXT;

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  level TEXT NOT NULL,
  category TEXT NOT NULL,
  code TEXT NOT NULL,
  drone_id TEXT REFERENCES drones(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  data TEXT,
  resolved_at TEXT
);
CREATE INDEX idx_notifications_org ON notifications(org_id, created_at);

CREATE TABLE notification_reads (
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_until TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
`,
  // 4: maintenance schedules and records, per-user preferences (custom dashboard).
  `
CREATE TABLE maintenance_tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  drone_id TEXT NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  interval_hours REAL,
  interval_flights INTEGER,
  interval_days REAL,
  notes TEXT NOT NULL DEFAULT '',
  assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  last_done_at TEXT NOT NULL,
  last_done_hours REAL NOT NULL DEFAULT 0,
  last_done_flights INTEGER NOT NULL DEFAULT 0,
  base_at TEXT NOT NULL,
  base_hours REAL NOT NULL DEFAULT 0,
  base_flights INTEGER NOT NULL DEFAULT 0,
  notified_status TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_maint_tasks_drone ON maintenance_tasks(drone_id);

CREATE TABLE maintenance_records (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  drone_id TEXT NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES maintenance_tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  done_at TEXT NOT NULL,
  done_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  hours REAL NOT NULL,
  flights INTEGER NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_maint_records_drone ON maintenance_records(drone_id, done_at);

CREATE TABLE maintenance_alerts (
  drone_id TEXT NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  level TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (drone_id, key)
);

CREATE TABLE user_preferences (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, org_id, key)
);
`,
  // 5: the plan a flight was flown with (a mission can be edited afterwards).
  `
ALTER TABLE flights ADD COLUMN mission_plan TEXT;
`,
  // 6: sign-ups waiting for their e-mail address to be confirmed (the account is created then).
  `
CREATE TABLE pending_signups (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  organisation_name TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX pending_signups_email ON pending_signups (email);
`,
  // 7: the mission loaded on each drone (kept over link drops and server restarts) and when a
  // flight began to fly its mission (a mission can be started in the air).
  `
CREATE TABLE drone_missions (
  drone_id TEXT PRIMARY KEY REFERENCES drones(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  plan TEXT NOT NULL,
  pilot_id TEXT,
  total INTEGER NOT NULL,
  running INTEGER NOT NULL DEFAULT 0,
  uploaded_at TEXT NOT NULL
);
ALTER TABLE flights ADD COLUMN mission_started_at INTEGER;
`,
  // 8: where a loaded mission was started in the air (its route starts there).
  `
ALTER TABLE drone_missions ADD COLUMN start TEXT;
`,
  // 9: a loaded mission sent with its blocked airspace check overridden (its start is not checked
  // again), and the geofences a drone enforced during a flight (for the compliance check).
  `
ALTER TABLE drone_missions ADD COLUMN airspace_accepted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE flights ADD COLUMN geofence TEXT;
`,
  // 10: flown schedules outlive their mission (history): the mission becomes optional and its name
  // is kept with the schedule.
  `
CREATE TABLE schedules_new (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  mission_id TEXT REFERENCES missions(id) ON DELETE SET NULL,
  mission_name TEXT NOT NULL DEFAULT '',
  drone_id TEXT NOT NULL REFERENCES drones(id) ON DELETE CASCADE,
  pilot_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  planned_at TEXT NOT NULL,
  status TEXT NOT NULL,
  flight_id TEXT REFERENCES flights(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
INSERT INTO schedules_new (id, org_id, mission_id, mission_name, drone_id, pilot_id, planned_at, status, flight_id, created_at)
  SELECT s.id, s.org_id, s.mission_id, COALESCE(m.name, ''), s.drone_id, s.pilot_id, s.planned_at, s.status, s.flight_id, s.created_at
    FROM schedules s LEFT JOIN missions m ON m.id = s.mission_id;
DROP TABLE schedules;
ALTER TABLE schedules_new RENAME TO schedules;
CREATE INDEX schedules_drone ON schedules(drone_id, planned_at);
CREATE INDEX schedules_org ON schedules(org_id, planned_at);
`,
  // 11: names made of spaces alone were once accepted (and stored empty): give them a name.
  `
UPDATE users SET name = CASE WHEN instr(email, '@') > 1 THEN substr(email, 1, instr(email, '@') - 1) ELSE 'User' END WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE organisations SET name = 'Unnamed organisation' WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE api_tokens SET name = 'API token' WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE fleets SET name = 'Unnamed fleet' WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE drones SET name = 'Unnamed drone' WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE missions SET name = 'Unnamed mission' WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE airspace_zones SET name = 'Unnamed zone' WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE swarm_operations SET name = 'Swarm operation' WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE maintenance_tasks SET name = 'Maintenance task' WHERE trim(name, ' ' || char(9) || char(10) || char(13)) = '';
UPDATE maintenance_records SET title = 'Maintenance' WHERE trim(title, ' ' || char(9) || char(10) || char(13)) = '';
`,
  // 12: names made of invisible characters alone (zero-width spaces …) were once accepted too.
  `
UPDATE users SET name = CASE WHEN instr(email, '@') > 1 THEN substr(email, 1, instr(email, '@') - 1) ELSE 'User' END WHERE trim(name, ${INVISIBLE}) = '';
UPDATE organisations SET name = 'Unnamed organisation' WHERE trim(name, ${INVISIBLE}) = '';
UPDATE api_tokens SET name = 'API token' WHERE trim(name, ${INVISIBLE}) = '';
UPDATE fleets SET name = 'Unnamed fleet' WHERE trim(name, ${INVISIBLE}) = '';
UPDATE drones SET name = 'Unnamed drone' WHERE trim(name, ${INVISIBLE}) = '';
UPDATE missions SET name = 'Unnamed mission' WHERE trim(name, ${INVISIBLE}) = '';
UPDATE airspace_zones SET name = 'Unnamed zone' WHERE trim(name, ${INVISIBLE}) = '';
UPDATE swarm_operations SET name = 'Swarm operation' WHERE trim(name, ${INVISIBLE}) = '';
UPDATE maintenance_tasks SET name = 'Maintenance task' WHERE trim(name, ${INVISIBLE}) = '';
UPDATE maintenance_records SET title = 'Maintenance' WHERE trim(title, ${INVISIBLE}) = '';
`,
  // 13: names made of the other invisible characters (tag characters, supplementary variation
  // selectors …), and line zones without a width (they covered nothing).
  `
UPDATE users SET name = CASE WHEN instr(email, '@') > 1 THEN substr(email, 1, instr(email, '@') - 1) ELSE 'User' END WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE organisations SET name = 'Unnamed organisation' WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE api_tokens SET name = 'API token' WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE fleets SET name = 'Unnamed fleet' WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE drones SET name = 'Unnamed drone' WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE missions SET name = 'Unnamed mission' WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE airspace_zones SET name = 'Unnamed zone' WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE swarm_operations SET name = 'Swarm operation' WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE maintenance_tasks SET name = 'Maintenance task' WHERE trim(name, ${INVISIBLE_ALL}) = '';
UPDATE maintenance_records SET title = 'Maintenance' WHERE trim(title, ${INVISIBLE_ALL}) = '';
UPDATE airspace_zones SET geometry = json_set(geometry, '$.bufferM', 1) WHERE json_extract(geometry, '$.kind') = 'line' AND json_extract(geometry, '$.bufferM') < 1;
`,
  // 14: when an authorisation was approved and when it was cancelled – it covers flights (and
  // reserves the airspace) in between, also after it was cancelled. Cancelled ones of before
  // lost their approval time (the cancellation overwrote it): they cover nothing.
  `
ALTER TABLE authorizations ADD COLUMN approved_at TEXT;
ALTER TABLE authorizations ADD COLUMN cancelled_at TEXT;
UPDATE authorizations SET approved_at = decided_at WHERE status = 'approved';
`,
  // 15: a preview of each flight's track (up to 100 points, for the flight map), stored when the
  // flight is finalised – older flights get theirs the first time the map shows them.
  `
ALTER TABLE flights ADD COLUMN track_preview TEXT;
`,
  // 16: who cancelled an authorisation, kept apart from who approved it. A cancellation used to
  // take the place of the decision: it is moved where it belongs (the approver is not known).
  `
ALTER TABLE authorizations ADD COLUMN cancelled_by TEXT;
UPDATE authorizations SET cancelled_by = decided_by, cancelled_at = COALESCE(cancelled_at, decided_at) WHERE status = 'cancelled';
UPDATE authorizations SET decided_by = NULL, decided_at = approved_at, decision_reason = NULL WHERE status = 'cancelled' AND decision_reason LIKE 'Cancelled by %';
`,
  // 17: requests decided by an external flight authority (UTM service): which one, its id of the
  // flight plan, where the exchange stands, its last error and its public page of the
  // reservation; and why a request was cancelled when the authority withdrew it.
  `
ALTER TABLE authorizations ADD COLUMN authority TEXT;
ALTER TABLE authorizations ADD COLUMN authority_ref TEXT;
ALTER TABLE authorizations ADD COLUMN authority_state TEXT;
ALTER TABLE authorizations ADD COLUMN authority_error TEXT;
ALTER TABLE authorizations ADD COLUMN authority_url TEXT;
ALTER TABLE authorizations ADD COLUMN cancel_reason TEXT;
CREATE INDEX authorizations_authority ON authorizations(authority, authority_state);
`,
  // 18: the external authority is known by its address (renaming it keeps the open exchanges),
  // and whether a submission was sent (its plan is withdrawn even when the answer was lost).
  `
ALTER TABLE authorizations ADD COLUMN authority_id TEXT;
ALTER TABLE authorizations ADD COLUMN authority_sent INTEGER NOT NULL DEFAULT 0;
UPDATE authorizations SET authority_sent = 1 WHERE authority_ref IS NOT NULL;
CREATE INDEX authorizations_authority_open ON authorizations(authority_id, authority_state, created_at, id);
`,
  // 19: placeholder reasons of requests never decided. Cancelled ones lose them (they were only
  // "awaiting" a decision); pending ones of the release that named the authority in them read as now.
  `
UPDATE authorizations SET decision_reason = NULL
 WHERE status = 'cancelled' AND decided_at IS NULL
   AND (decision_reason IN ('Requires review by a mission manager', 'Awaiting the flight authority''s decision')
        OR decision_reason LIKE 'Submitted to % – awaiting its decision%'
        OR decision_reason LIKE 'Awaiting the flight authority''s decision (%');
UPDATE authorizations
   SET decision_reason = 'Awaiting the flight authority''s decision' ||
       CASE WHEN instr(decision_reason, 'awaiting its decision (') > 0 THEN substr(decision_reason, instr(decision_reason, 'awaiting its decision (') + 21) ELSE '' END
 WHERE status = 'pending' AND decision_reason LIKE 'Submitted to % – awaiting its decision%';
`,
  // 20: errors of exchanges that are over. Earlier releases left the last error of a submission on
  // requests cancelled (or expired) before it ever reached the authority; only a withdrawal given
  // up keeps its error (it says the plan may still be there).
  `
UPDATE authorizations SET authority_error = NULL
 WHERE authority_state = 'closed' AND authority_error IS NOT NULL
   AND authority_error NOT LIKE 'Could not withdraw the flight plan:%';
`,
  // 21: what lists and checks order and filter by, in indexes of its own: a row's columns after a
  // long plan, corridor or list of conflicts are read only by going through it – lists and checks
  // of many large missions and authorisations read the index instead.
  `
CREATE INDEX missions_org_updated ON missions(org_id, updated_at, id, swarm_id);
CREATE INDEX authorizations_org_window ON authorizations(org_id, status, start_at, end_at);
CREATE INDEX authorizations_org_list ON authorizations(org_id, created_at, status, end_at, id);
CREATE INDEX authorizations_public ON authorizations(status, is_public, start_at, end_at);
`,
  // 22: the points of an authorisation's volume (a corridor's line; a cylinder: 1), for the limit on
  // what an organisation's open authorisations – requested or in effect – hold in all: counted in an
  // index of its own, no corridor read.
  `
ALTER TABLE authorizations ADD COLUMN points INTEGER NOT NULL DEFAULT 1;
UPDATE authorizations SET points = COALESCE(json_array_length(geometry, '$.line'), 1)
 WHERE json_valid(geometry) AND json_extract(geometry, '$.kind') = 'corridor';
CREATE INDEX authorizations_org_open ON authorizations(org_id, status, end_at, points);
`,
  // 23: what the lists, counts and sums of an organisation's flights go through, in indexes of their
  // own – counted and summed without reading a flight's row (its track, plan and checks): whether
  // the flight was compliant (kept from its compliance check by triggers), the columns lists filter
  // and order by, and each drone's flight time, distance, health and batteries (replacing the index
  // of the drone's flights by start: the same first columns).
  `
ALTER TABLE flights ADD COLUMN compliant INTEGER;
UPDATE flights SET compliant = CASE WHEN json_valid(compliance) THEN json_extract(compliance, '$.compliant') END WHERE compliance IS NOT NULL;
CREATE TRIGGER flights_compliant_inserted AFTER INSERT ON flights WHEN NEW.compliance IS NOT NULL BEGIN
  UPDATE flights SET compliant = CASE WHEN json_valid(NEW.compliance) THEN json_extract(NEW.compliance, '$.compliant') END WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER flights_compliant_checked AFTER UPDATE OF compliance ON flights BEGIN
  UPDATE flights SET compliant = CASE WHEN json_valid(NEW.compliance) THEN json_extract(NEW.compliance, '$.compliant') END WHERE rowid = NEW.rowid;
END;
DROP INDEX IF EXISTS flights_drone;
CREATE INDEX flights_org_list ON flights(org_id, started_at, drone_id, pilot_id, status, compliant, start_lat, id);
CREATE INDEX flights_drone_usage ON flights(drone_id, started_at, duration_s, distance_m, health_score, battery_start, battery_end, status);
CREATE INDEX drones_fleet ON drones(fleet_id);
`,
  // 24: authorisations in effect at some time of a period are found by their end (an authorisation
  // spans at most 7 days) – the ended ones never read, however many there are (see
  // airspace/in-effect.ts); the indexes by their start are no longer used.
  `
CREATE INDEX authorizations_ending ON authorizations(status, end_at, start_at, is_public);
DROP INDEX IF EXISTS authorizations_window;
DROP INDEX IF EXISTS authorizations_org_window;
DROP INDEX IF EXISTS authorizations_public;
`,
  // 25: a mission's statistics kept by themselves (worked out from its plan the first time it is
  // listed, again after the plan changes – a small row: the mission's, with its plan, not written
  // again): the list writes each mission's stored plan as it is, not read and written again.
  `
CREATE TABLE mission_stats (
  mission_id TEXT PRIMARY KEY REFERENCES missions(id) ON DELETE CASCADE,
  stats TEXT NOT NULL
);
CREATE TRIGGER missions_stats_stale AFTER UPDATE OF plan ON missions BEGIN
  DELETE FROM mission_stats WHERE mission_id = NEW.id;
END;
`,
  // 26: a drone's flights in an order of their own – by start, those started at the same moment by
  // their id – read a page at a time from where the last page ended, however many share a start
  // (see flights/drone-totals.ts; replacing the index by start and then flight time). The columns
  // that refer to an organisation, mission, drone, flight, firmware package or maintenance task in an
  // index: deleting one clears or deletes what refers to it without reading through a whole table
  // (see db/batches.ts). The flights being recorded live by themselves: a drone, an organisation or
  // a mission in use is found without reading through its flights. Notifications by their category
  // and webhook deliveries by their event, then by time: those kept long enough are removed a batch
  // at a time, each read from the index directly. An airspace authorisation of a drone that is
  // deleted keeps that it was the drone's (`drone_deleted`, set by the database itself whichever way
  // the drone goes): with no drone, it would read as one for the whole organisation – covering every
  // other drone, live and in the compliance of their flights. An organisation's drones in the order
  // of their name: the drone list's order read in one go. A member's notifications read up to a time
  // still to come (an earlier release kept the one asked for): read up to the upgrade – those that
  // come later are unread.
  `
DROP INDEX IF EXISTS flights_drone_usage;
CREATE INDEX flights_drone_history ON flights(drone_id, started_at, id, duration_s, distance_m, health_score, battery_start, battery_end, status);
CREATE INDEX flights_mission ON flights(mission_id, status) WHERE mission_id IS NOT NULL;
CREATE INDEX flights_live_drone ON flights(drone_id) WHERE status = 'in_progress' AND source = 'live';
CREATE INDEX flights_live_org ON flights(org_id, started_at) WHERE status = 'in_progress' AND source = 'live';
CREATE INDEX notifications_drone ON notifications(drone_id) WHERE drone_id IS NOT NULL;
CREATE INDEX notifications_category ON notifications(category, created_at);
CREATE INDEX authorizations_drone ON authorizations(drone_id, status, end_at) WHERE drone_id IS NOT NULL;
ALTER TABLE authorizations ADD COLUMN drone_deleted INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER drones_authorizations_kept BEFORE DELETE ON drones BEGIN
  UPDATE authorizations SET drone_deleted = 1 WHERE drone_id = OLD.id;
END;
CREATE INDEX authorizations_mission ON authorizations(mission_id) WHERE mission_id IS NOT NULL;
CREATE INDEX schedules_mission ON schedules(mission_id) WHERE mission_id IS NOT NULL;
CREATE INDEX schedules_flight ON schedules(flight_id) WHERE flight_id IS NOT NULL;
CREATE INDEX firmware_updates_package ON firmware_updates(package_id);
CREATE INDEX maintenance_records_task ON maintenance_records(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX swarm_operations_mission ON swarm_operations(base_mission_id) WHERE base_mission_id IS NOT NULL;
CREATE INDEX drone_missions_mission ON drone_missions(mission_id);
CREATE INDEX webhook_deliveries_event ON webhook_deliveries(event, created_at);
CREATE INDEX api_tokens_org ON api_tokens(org_id);
CREATE INDEX flight_files_org ON flight_files(org_id);
CREATE INDEX payload_images_org ON payload_images(org_id);
CREATE INDEX firmware_packages_org ON firmware_packages(org_id);
CREATE INDEX firmware_updates_org ON firmware_updates(org_id);
CREATE INDEX maintenance_tasks_org ON maintenance_tasks(org_id);
CREATE INDEX maintenance_records_org ON maintenance_records(org_id);
CREATE INDEX user_preferences_org ON user_preferences(org_id);
CREATE INDEX drones_org_name ON drones(org_id, name);
UPDATE notification_reads SET read_until = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE read_until > strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
`,
  // 27: the active windows of airspace zones as `toISOString()` writes them. An earlier release kept
  // them as they were sent – checked as JSON Schema's `date-time` only, which also takes a leap
  // second (23:59:60): read as no time at all, such a zone was never in force. Each is now the
  // instant it is (a leap second the second after 23:59:59; see `storedInstantMs`); one that cannot
  // be read at all no longer bounds the zone – in force rather than never – and its notes say so.
  (db) => {
    const stored = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    const zones = db.all<{ id: string; active_from: string | null; active_to: string | null; notes: string | null }>(
      'SELECT id, active_from, active_to, notes FROM airspace_zones WHERE active_from IS NOT NULL OR active_to IS NOT NULL',
    );
    for (const z of zones) {
      if ((z.active_from === null || stored.test(z.active_from)) && (z.active_to === null || stored.test(z.active_to))) continue;
      const unread: string[] = [];
      const read = (v: string | null, what: string): string | null => {
        if (v === null) return null;
        const iso = storedIso(v);
        if (iso === null) unread.push(`${what} "${v}"`);
        return iso;
      };
      const from = read(z.active_from, 'active from');
      const to = read(z.active_to, 'active to');
      const note = unread.length ? `${z.notes ? `${z.notes}\n` : ''}[Upgrade: ${unread.join(' and ')} is no time that exists – the zone is in force without it]` : z.notes;
      db.run('UPDATE airspace_zones SET active_from = ?, active_to = ?, notes = ? WHERE id = ?', from, to, note, z.id);
    }
  },
  // 28: the public safety map finds the approved public reservations of a window – and of an area –
  // in an R*Tree (`public_reservations`: an entry per reservation, the box of its volume and the
  // hours of its window, kept by triggers): what it reads and writes is bounded by what it shows
  // (see airspace/public-map.ts), however many there are. The boxes are kept with the authorisations
  // (`min_lat` … `max_lon`, none: anywhere); a count of the changes to what the map shows
  // (`change_counters`) tells when an answer it keeps is out of date.
  (db) => {
    db.exec(`
ALTER TABLE authorizations ADD COLUMN min_lat REAL;
ALTER TABLE authorizations ADD COLUMN max_lat REAL;
ALTER TABLE authorizations ADD COLUMN min_lon REAL;
ALTER TABLE authorizations ADD COLUMN max_lon REAL;
`);
    // Those that are or can still be approved (requested or in effect, and every approved one).
    for (let after = 0; ; ) {
      const rows = db.all<{ rid: number; geometry: string }>("SELECT rowid AS rid, geometry FROM authorizations WHERE rowid > ? AND status IN ('pending', 'approved') ORDER BY rowid LIMIT 1000", after);
      for (const r of rows) {
        const box = storedAuthBox(r.geometry);
        if (box) db.run('UPDATE authorizations SET min_lat = ?, max_lat = ?, min_lon = ?, max_lon = ? WHERE rowid = ?', box.minLat, box.maxLat, box.minLon, box.maxLon, r.rid);
      }
      if (rows.length < 1000) break;
      after = rows[rows.length - 1]!.rid;
    }
    db.exec(`
CREATE VIRTUAL TABLE public_reservations USING rtree(id, min_lon, max_lon, min_lat, max_lat, min_h, max_h, +start_at, +end_at, +points, +chars);
CREATE TABLE change_counters (name TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
INSERT INTO change_counters (name, n) VALUES ('public_reservations', 0);
INSERT INTO public_reservations (id, min_lon, max_lon, min_lat, max_lat, min_h, max_h, start_at, end_at, points, chars)
  SELECT ${PUBLIC_RESERVATION_ENTRY('a')} FROM authorizations a WHERE a.status = 'approved' AND a.is_public = 1;
CREATE TRIGGER authorizations_public_added AFTER INSERT ON authorizations WHEN NEW.status = 'approved' AND NEW.is_public = 1 BEGIN
  DELETE FROM public_reservations WHERE id = NEW.rowid;
  INSERT INTO public_reservations (id, min_lon, max_lon, min_lat, max_lat, min_h, max_h, start_at, end_at, points, chars) SELECT ${PUBLIC_RESERVATION_ENTRY('NEW')};
  UPDATE change_counters SET n = n + 1 WHERE name = 'public_reservations';
END;
CREATE TRIGGER authorizations_public_changed
  AFTER UPDATE OF status, is_public, org_id, reference, geometry, max_alt_m, start_at, end_at, min_lat, max_lat, min_lon, max_lon ON authorizations
  WHEN (OLD.status = 'approved' AND OLD.is_public = 1) OR (NEW.status = 'approved' AND NEW.is_public = 1) BEGIN
  DELETE FROM public_reservations WHERE id = OLD.rowid;
  INSERT INTO public_reservations (id, min_lon, max_lon, min_lat, max_lat, min_h, max_h, start_at, end_at, points, chars)
    SELECT ${PUBLIC_RESERVATION_ENTRY('NEW')} WHERE NEW.status = 'approved' AND NEW.is_public = 1;
  UPDATE change_counters SET n = n + 1 WHERE name = 'public_reservations';
END;
CREATE TRIGGER authorizations_public_removed AFTER DELETE ON authorizations WHEN OLD.status = 'approved' AND OLD.is_public = 1 BEGIN
  DELETE FROM public_reservations WHERE id = OLD.rowid;
  UPDATE change_counters SET n = n + 1 WHERE name = 'public_reservations';
END;
CREATE TRIGGER organisations_public_name AFTER UPDATE OF name ON organisations BEGIN
  UPDATE change_counters SET n = n + 1 WHERE name = 'public_reservations';
END;
`);
  },
  // 29: the audit trail and an organisation's authorisations listed a page at a time, however long
  // they are: how many there are is kept by triggers (`list_counts`: an organisation's audit entries,
  // and its authorisations of each status), not counted at each request; a deep page is found a step
  // at a time (see lib/keyset.ts). An organisation's authorisations of a status in the order they
  // were made – those made at the same time by their rowid, as the list orders them (no sorting): a
  // list of one status passes over only those.
  `
CREATE TABLE list_counts (
  org_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  list TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (org_id, list)
) WITHOUT ROWID;
INSERT INTO list_counts (org_id, list, n) SELECT org_id, 'audit', COUNT(*) FROM audit_log GROUP BY org_id;
INSERT INTO list_counts (org_id, list, n) SELECT org_id, 'auth:' || status, COUNT(*) FROM authorizations GROUP BY org_id, status;
CREATE TRIGGER audit_log_counted AFTER INSERT ON audit_log BEGIN
  INSERT INTO list_counts (org_id, list, n) VALUES (NEW.org_id, 'audit', 1) ON CONFLICT (org_id, list) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER audit_log_uncounted AFTER DELETE ON audit_log BEGIN
  UPDATE list_counts SET n = n - 1 WHERE org_id = OLD.org_id AND list = 'audit';
END;
CREATE TRIGGER authorizations_counted AFTER INSERT ON authorizations BEGIN
  INSERT INTO list_counts (org_id, list, n) VALUES (NEW.org_id, 'auth:' || NEW.status, 1) ON CONFLICT (org_id, list) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER authorizations_recounted AFTER UPDATE OF org_id, status ON authorizations WHEN OLD.org_id IS NOT NEW.org_id OR OLD.status IS NOT NEW.status BEGIN
  UPDATE list_counts SET n = n - 1 WHERE org_id = OLD.org_id AND list = 'auth:' || OLD.status;
  INSERT INTO list_counts (org_id, list, n) VALUES (NEW.org_id, 'auth:' || NEW.status, 1) ON CONFLICT (org_id, list) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER authorizations_uncounted AFTER DELETE ON authorizations BEGIN
  UPDATE list_counts SET n = n - 1 WHERE org_id = OLD.org_id AND list = 'auth:' || OLD.status;
END;
CREATE INDEX authorizations_org_status_list ON authorizations(org_id, status, created_at);
`,
  // 30: an organisation's notifications grow with time (UTM alerts are kept two years): each way
  // they are read has an index of its own, read from where it begins – the unresolved ones (the
  // conditions still going on) by time, those of a category by time (a report's UTM alerts), a
  // drone's by time (a report of one drone). A flight's images in the order they are listed (by
  // the time they were taken): their order read from the index, no sorting. An organisation's and
  // a drone's firmware updates by time (their lists: the latest, not all of them sorted – each
  // request adds one, so an offline drone's grow with every request). An account's API tokens
  // (listed by time, counted against their cap) and password reset links by the account. What
  // earlier releases kept without bound: sessions that expired, those beyond an account's newest
  // 100 (see auth/auth.ts), reset links used or expired – ended.
  `
DROP INDEX notifications_drone;
CREATE INDEX notifications_drone ON notifications(drone_id, created_at) WHERE drone_id IS NOT NULL;
CREATE INDEX notifications_unresolved ON notifications(org_id, created_at) WHERE resolved_at IS NULL;
CREATE INDEX notifications_org_category ON notifications(org_id, category, created_at);
DROP INDEX payload_images_flight;
CREATE INDEX payload_images_flight ON payload_images(flight_id, captured_at, created_at);
DROP INDEX firmware_updates_org;
CREATE INDEX firmware_updates_org ON firmware_updates(org_id, created_at);
CREATE INDEX firmware_updates_drone_time ON firmware_updates(drone_id, created_at);
CREATE INDEX api_tokens_user ON api_tokens(user_id, created_at);
CREATE INDEX password_resets_user ON password_resets(user_id);
DELETE FROM password_resets WHERE used_at IS NOT NULL OR expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
DELETE FROM sessions WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
DELETE FROM sessions WHERE rowid IN (
  SELECT rowid FROM (SELECT rowid, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC, rowid DESC) AS n FROM sessions) WHERE n > 100
);
`,
  // 31: a volume across the antimeridian is kept with the box it has there – its east past 180°
  // (see airspace/auth-box.ts). Earlier releases gave it every longitude, and the public safety map
  // sent it with the answer for any area in its latitudes: the boxes of every longitude of the
  // authorisations requested or approved are worked out again (those reaching a pole stay so).
  (db) => {
    for (let after = 0; ; ) {
      const rows = db.all<{ rid: number; geometry: string }>(
        "SELECT rowid AS rid, geometry FROM authorizations WHERE rowid > ? AND status IN ('pending', 'approved') AND min_lon <= -180 AND max_lon >= 180 ORDER BY rowid LIMIT 1000",
        after,
      );
      for (const r of rows) {
        const box = storedAuthBox(r.geometry);
        if (box && box.maxLon - box.minLon < 360) db.run('UPDATE authorizations SET min_lon = ?, max_lon = ? WHERE rowid = ?', box.minLon, box.maxLon, r.rid);
      }
      if (rows.length < 1000) break;
      after = rows[rows.length - 1]!.rid;
    }
  },
  // 32: earlier releases boxed a volume by its points' longitudes as they are – a corridor from
  // 179.8° to -179.8° got -179.8° to 179.8°, the rest of the world and not where it is – and gave
  // every longitude only to one whose margin went past ±180°: migration 31 worked out again only
  // those. A box from the points as they are is half the world wide or wider exactly where two of
  // them are more than 180° apart (the short way between them across the antimeridian, as the
  // checks take it): the boxes that wide of the authorisations requested or approved are worked
  // out again (one that is so as it is stays so).
  (db) => reboxWide(db),
  // 33: an organisation's (or a drone's) operations listed in the order of their time and id, each
  // page found in the index itself from where the one before ended – after the time and the rowid
  // of the last one read, which SQLite finds in an index by the time alone, the operations planned
  // at the same time as it were read again for each page. The drone's holds the organisation too
  // (nothing else is read for the order).
  (db) => {
    db.exec(`
DROP INDEX schedules_org;
CREATE INDEX schedules_org ON schedules(org_id, planned_at, id);
DROP INDEX schedules_drone;
CREATE INDEX schedules_drone ON schedules(drone_id, planned_at, id, org_id);
`);
  },
  // 34: a corridor's points are boxed each the short way round from the one before, as its edges go
  // and as the checks take them – earlier releases took each the short way round from the first,
  // and boxed one going on more than half way round a pole from its first point (180° of longitude)
  // on the wrong side of the world there. A box from the points so taken is half the world wide or
  // wider wherever that changes it: those of the authorisations requested or approved are worked
  // out again, as by migration 32.
  (db) => reboxWide(db),
  // 35: earlier releases wrote an upload in its place as it came – a server stopped in the middle of
  // one left the part written there, which no row refers to (this release writes it below
  // `incoming/`, swept at every start). A task done once at the next start: the files in their
  // place that no row refers to removed (see `runStartupTasks`). (The table also marks a demo
  // seeding under way, one cut short then done again: see `SEEDING_TASK` in demo/demo.ts.)
  (db) => {
    db.exec('CREATE TABLE startup_tasks (name TEXT PRIMARY KEY, created_at TEXT NOT NULL)');
    db.run("INSERT INTO startup_tasks (name, created_at) VALUES ('sweep_placed_files', ?)", new Date().toISOString());
  },
];

/**
 * The boxes of the authorisations requested or approved that are half the world wide or wider
 * worked out again (`storedAuthBox`), a thousand rows at a time – those that differ written.
 */
function reboxWide(db: MigrationDb): void {
  for (let after = 0; ; ) {
    const rows = db.all<{ rid: number; geometry: string; min_lat: number; max_lat: number; min_lon: number; max_lon: number }>(
      "SELECT rowid AS rid, geometry, min_lat, max_lat, min_lon, max_lon FROM authorizations WHERE rowid > ? AND status IN ('pending', 'approved') AND max_lon - min_lon >= 180 ORDER BY rowid LIMIT 1000",
      after,
    );
    for (const r of rows) {
      const box = storedAuthBox(r.geometry);
      if (box && (box.minLat !== r.min_lat || box.maxLat !== r.max_lat || box.minLon !== r.min_lon || box.maxLon !== r.max_lon)) {
        db.run('UPDATE authorizations SET min_lat = ?, max_lat = ?, min_lon = ?, max_lon = ? WHERE rowid = ?', box.minLat, box.maxLat, box.minLon, box.maxLon, r.rid);
      }
    }
    if (rows.length < 1000) break;
    after = rows[rows.length - 1]!.rid;
  }
}
