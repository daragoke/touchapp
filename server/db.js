const Database = require("better-sqlite3");
const path = require("path");
const db = new Database(path.join(__dirname, "touchd.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL, role TEXT NOT NULL, pin_hash TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS monthly_scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    month TEXT NOT NULL, scores_json TEXT NOT NULL DEFAULT '{}',
    disqualified INTEGER NOT NULL DEFAULT 0, note TEXT DEFAULT '',
    bonus_override INTEGER,
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(staff_id, month)
  );
  CREATE TABLE IF NOT EXISTS daily_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    date TEXT NOT NULL, score REAL NOT NULL DEFAULT 0,
    overtime_minutes INTEGER NOT NULL DEFAULT 0,
    revenue INTEGER NOT NULL DEFAULT 0, clients_served INTEGER NOT NULL DEFAULT 0,
    new_clients INTEGER NOT NULL DEFAULT 0, returning_clients INTEGER NOT NULL DEFAULT 0,
    clients_rebooked INTEGER NOT NULL DEFAULT 0, no_shows INTEGER NOT NULL DEFAULT 0,
    retail_sales INTEGER NOT NULL DEFAULT 0, redos INTEGER NOT NULL DEFAULT 0,
    photos_taken INTEGER NOT NULL DEFAULT 0, wigs_added INTEGER NOT NULL DEFAULT 0,
    inquiries INTEGER NOT NULL DEFAULT 0, inquiries_converted INTEGER NOT NULL DEFAULT 0,
    reviews_received INTEGER NOT NULL DEFAULT 0, review_score_avg REAL NOT NULL DEFAULT 0,
    complaints INTEGER NOT NULL DEFAULT 0, scores_json TEXT NOT NULL DEFAULT '{}',
    note TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(staff_id, date)
  );
  CREATE TABLE IF NOT EXISTS staff_targets (
    staff_id INTEGER PRIMARY KEY REFERENCES staff(id) ON DELETE CASCADE,
    monthly_revenue_target INTEGER NOT NULL DEFAULT 0,
    daily_capacity INTEGER NOT NULL DEFAULT 8,
    rebooking_target REAL NOT NULL DEFAULT 70,
    monthly_salary INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS admin_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    admin_role TEXT NOT NULL DEFAULT 'ops_manager',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS pips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    start_date TEXT NOT NULL, reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    end_date TEXT, outcome_note TEXT DEFAULT '',
    created_by TEXT DEFAULT 'admin',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS pip_checkins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pip_id INTEGER NOT NULL REFERENCES pips(id) ON DELETE CASCADE,
    date TEXT NOT NULL, score REAL, note TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS complaints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL, client_name TEXT DEFAULT 'Anonymous',
    staff_id INTEGER REFERENCES staff(id) ON DELETE SET NULL,
    description TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'medium',
    status TEXT NOT NULL DEFAULT 'open', resolution TEXT DEFAULT '',
    resolved_at TEXT, created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS coaching_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    date TEXT NOT NULL, note TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'general',
    created_by TEXT DEFAULT 'admin',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS attendance_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'present',
    minutes_late INTEGER DEFAULT 0, note TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(staff_id, date)
  );


  CREATE TABLE IF NOT EXISTS career_path_levels (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    track       TEXT NOT NULL,
    level_order INTEGER NOT NULL,
    level_id    TEXT NOT NULL,
    title       TEXT NOT NULL,
    min_salary  INTEGER NOT NULL DEFAULT 0,
    max_salary  INTEGER,
    benefits    TEXT NOT NULL DEFAULT '',
    badge       TEXT DEFAULT '',
    updated_at  TEXT DEFAULT (datetime('now')),
    UNIQUE(track, level_order)
  );

  CREATE TABLE IF NOT EXISTS salary_deductions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id   INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    month      TEXT NOT NULL,
    amount     INTEGER NOT NULL DEFAULT 0,
    reason     TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
  );


  CREATE TABLE IF NOT EXISTS career_paths (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    track_key   TEXT NOT NULL,
    track_name  TEXT NOT NULL,
    track_icon  TEXT NOT NULL DEFAULT '',
    track_color TEXT NOT NULL DEFAULT '#5c1233',
    level_order INTEGER NOT NULL DEFAULT 0,
    title       TEXT NOT NULL,
    salary_min  INTEGER NOT NULL DEFAULT 0,
    salary_max  INTEGER,
    benefits    TEXT NOT NULL DEFAULT '',
    badge       TEXT NOT NULL DEFAULT '',
    updated_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS staff_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id    INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    subject     TEXT NOT NULL,
    body        TEXT NOT NULL,
    type        TEXT NOT NULL DEFAULT 'message',
    status      TEXT NOT NULL DEFAULT 'unread',
    admin_reply TEXT DEFAULT '',
    replied_at  TEXT,
    created_at  TEXT DEFAULT (datetime('now'))
  );
`);

const migrations = [
  "ALTER TABLE staff_targets ADD COLUMN monthly_salary INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE daily_entries ADD COLUMN scores_json TEXT NOT NULL DEFAULT '{}'",
  "ALTER TABLE monthly_scores ADD COLUMN bonus_override INTEGER",
];
migrations.forEach(sql => { try { db.exec(sql); } catch(e) {} });

db.exec(`CREATE TABLE IF NOT EXISTS career_paths (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_key TEXT NOT NULL, track_name TEXT NOT NULL,
  track_icon TEXT NOT NULL DEFAULT '', track_color TEXT NOT NULL DEFAULT '#5c1233',
  level_order INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL,
  salary_min INTEGER NOT NULL DEFAULT 0, salary_max INTEGER,
  benefits TEXT NOT NULL DEFAULT '', badge TEXT NOT NULL DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now'))
);`);

db.exec(`CREATE TABLE IF NOT EXISTS career_path_levels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track TEXT NOT NULL, level_order INTEGER NOT NULL, level_id TEXT NOT NULL,
  title TEXT NOT NULL, min_salary INTEGER NOT NULL DEFAULT 0, max_salary INTEGER,
  benefits TEXT NOT NULL DEFAULT '', badge TEXT DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(track, level_order)
);`);

db.exec(`CREATE TABLE IF NOT EXISTS salary_deductions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  month TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now'))
);`);

module.exports = db;
