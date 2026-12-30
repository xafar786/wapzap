// Number checker: takes an uploaded sheet and asks WhatsApp which of its phone
// numbers have an account. No messages are sent. Results are saved after every
// batch, so a check can be stopped and continued, also after a restart.
import { db, transaction } from './db.js';
import { csvCell } from './csv.js';
import { parseSheet } from './sheet.js';
import * as wa from './whatsapp.js';

// Asking about too many numbers too quickly can get an account restricted.
export const BATCH_SIZE = 20;
export const PAUSE_MIN_MS = 4000;
export const PAUSE_MAX_MS = 9000;
const RECONNECT_WAIT_MS = 2 * 60 * 1000;
const MAX_ERRORS = 3; // failed batches in a row before giving up

db.exec(`
  CREATE TABLE IF NOT EXISTS checks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,                  -- uploaded file name
    number_column TEXT,
    name_column   TEXT,
    status        TEXT NOT NULL DEFAULT 'ready',  -- ready | running | done | stopped | failed
    stage         TEXT,
    error         TEXT,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS check_numbers (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    check_id INTEGER NOT NULL REFERENCES checks(id) ON DELETE CASCADE,
    row      INTEGER NOT NULL,                    -- row in the uploaded file
    name     TEXT NOT NULL,
    raw      TEXT NOT NULL,                       -- as written in the file
    number   TEXT,                                -- international digits, NULL if invalid
    display  TEXT,
    status   TEXT NOT NULL,                       -- pending | yes | no | invalid | duplicate
    reason   TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_check_numbers ON check_numbers (check_id, status);

  UPDATE checks SET status = 'stopped', stage = NULL,
    error = 'The app was closed before this check finished. Press Continue to check the rest.'
  WHERE status = 'running';
`);

let current = null; // { id, stop, wake } while a check is running

const pendingCount = (id) =>
  db.prepare("SELECT COUNT(*) AS n FROM check_numbers WHERE check_id = ? AND status = 'pending'").get(id).n;

function update(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE checks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(
    ...keys.map((k) => fields[k]),
    id
  );
}

function summary(check) {
  const counts = { pending: 0, yes: 0, no: 0, invalid: 0, duplicate: 0 };
  for (const r of db
    .prepare('SELECT status, COUNT(*) AS n FROM check_numbers WHERE check_id = ? GROUP BY status')
    .all(check.id)) {
    counts[r.status] = r.n;
  }
  const unnamed = db
    .prepare("SELECT COUNT(*) AS n FROM check_numbers WHERE check_id = ? AND status = 'yes' AND name = ''")
    .get(check.id).n;
  const batches = Math.ceil(counts.pending / BATCH_SIZE);
  const secondsLeft = Math.round((batches * ((PAUSE_MIN_MS + PAUSE_MAX_MS) / 2 + 1000)) / 1000);
  return { ...check, counts, unnamed, secondsLeft };
}

export function listChecks() {
  return db.prepare('SELECT * FROM checks ORDER BY id DESC').all().map(summary);
}

export function getCheck(id) {
  const check = db.prepare('SELECT * FROM checks WHERE id = ?').get(Number(id));
  return check ? summary(check) : null;
}

export function getNumbers(id, { status = null, limit = 500 } = {}) {
  return db
    .prepare(
      `SELECT row, name, raw, number, display, status, reason FROM check_numbers
       WHERE check_id = ? ${status ? 'AND status = ?' : ''} ORDER BY id LIMIT ?`
    )
    .all(...[Number(id), ...(status ? [status] : []), limit]);
}

// Reads the uploaded file and saves its numbers. Nothing is checked yet.
export async function createCheck(buffer, filename) {
  const { rows, numberColumn, nameColumn } = await parseSheet(buffer);
  const name = String(filename ?? '').trim().slice(0, 120) || 'Uploaded sheet';
  return transaction(() => {
    const id = Number(
      db
        .prepare('INSERT INTO checks (name, number_column, name_column, created_at) VALUES (?, ?, ?, ?)')
        .run(name, numberColumn, nameColumn, Date.now()).lastInsertRowid
    );
    const insert = db.prepare(
      'INSERT INTO check_numbers (check_id, row, name, raw, number, display, status, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    for (const r of rows) insert.run(id, r.row, r.name, r.raw, r.number, r.display, r.status, r.reason);
    return id;
  });
}

// Starts a check, or continues one that was stopped, in the background.
export function startCheck(id, accountId) {
  if (current) throw new Error('A check is already running. Wait for it to finish or stop it first.');
  if (!pendingCount(id)) throw new Error('All numbers in this sheet have already been checked.');
  const job = { id, stop: false, wake: null };
  current = job;
  update(id, { status: 'running', stage: 'Checking…', error: null });
  run(job, accountId)
    .then(() => update(id, { status: pendingCount(id) ? 'stopped' : 'done', stage: null }))
    .catch((err) => {
      console.error('Number check error:', err);
      update(id, { status: 'failed', stage: null, error: String(err?.message || err).slice(0, 300) });
    })
    .finally(() => {
      current = null;
    });
}

export function stopCheck(id) {
  if (current?.id !== Number(id)) return;
  current.stop = true;
  current.wake?.(); // do not wait for the pause to end
}

export function deleteCheck(id) {
  if (current?.id === Number(id)) throw new Error('Stop this check before deleting it.');
  db.prepare('DELETE FROM checks WHERE id = ?').run(Number(id));
}

function pause(job, ms) {
  if (job.stop) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    job.wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

async function waitForConnection(job, accountId) {
  if (wa.isConnected(accountId)) return;
  update(job.id, { stage: 'Waiting for WhatsApp to reconnect…' });
  const deadline = Date.now() + RECONNECT_WAIT_MS;
  while (!job.stop && !wa.isConnected(accountId)) {
    if (!wa.getAccount(accountId)) throw new Error('The WhatsApp account used for this check was removed.');
    if (Date.now() > deadline) {
      throw new Error('WhatsApp got disconnected. Reconnect the account, then press Continue.');
    }
    await pause(job, 1000);
  }
  update(job.id, { stage: 'Checking…' });
}

async function run(job, accountId) {
  const next = db.prepare(
    "SELECT id, number FROM check_numbers WHERE check_id = ? AND status = 'pending' ORDER BY id LIMIT ?"
  );
  const save = db.prepare('UPDATE check_numbers SET status = ? WHERE id = ?');
  let errors = 0;

  while (!job.stop) {
    const batch = next.all(job.id, BATCH_SIZE);
    if (!batch.length) return;
    await waitForConnection(job, accountId);
    if (job.stop) return;

    try {
      const onWhatsApp = await wa.checkNumbers(accountId, batch.map((r) => r.number));
      transaction(() => {
        for (const r of batch) save.run(onWhatsApp.has(r.number) ? 'yes' : 'no', r.id);
      });
      errors = 0;
    } catch (err) {
      // The batch stays pending: an error never counts as "not on WhatsApp".
      if (wa.isConnected(accountId) && ++errors >= MAX_ERRORS) {
        throw new Error(`WhatsApp did not answer (${err?.message || err}). Wait a while, then press Continue.`);
      }
    }
    if (pendingCount(job.id)) {
      const ms = PAUSE_MIN_MS + Math.random() * (PAUSE_MAX_MS - PAUSE_MIN_MS);
      await pause(job, ms * (1 + errors * 2)); // back off after errors
    }
  }
}

// CSV of the numbers that are on WhatsApp, in the "name,number" shape the
// campaign upload expects. fallbackName fills in rows without a name.
export function checkCsv(id, { fallbackName = '' } = {}) {
  const rows = db
    .prepare("SELECT name, number FROM check_numbers WHERE check_id = ? AND status = 'yes' ORDER BY id")
    .all(Number(id));
  return ['name,number', ...rows.map((r) => [r.name || fallbackName, '+' + r.number].map(csvCell).join(','))].join('\n') + '\n';
}
