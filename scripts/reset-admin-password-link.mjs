// Issue a one-time admin password reset link from the server shell.
// For the forgotten-password case: the operator with server access runs
// this, opens the printed link, and sets a new password themselves.
// The link works once and expires in 1 hour; only the token hash is stored.
//
// Usage:
//   node scripts/reset-admin-password-link.mjs [username] [--url https://your-host]
// Environment: DATA_DIR (default ./data), PUBLIC_URL (base for the link).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let username = 'admin';
let base = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--url') base = String(args[++i] || '').replace(/\/+$/, '');
  else if (!args[i].startsWith('--')) username = args[i];
}
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const dbPath = path.join(dataDir, 'agentyr.db');
if (!fs.existsSync(dbPath)) {
  console.error(`No database at ${dbPath}. Set DATA_DIR to the server's data folder.`);
  process.exit(1);
}
const db = new DatabaseSync(dbPath);
db.exec(`CREATE TABLE IF NOT EXISTS admin_password_resets(
  id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id INTEGER NOT NULL,
  token_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL,
  used_at TEXT, created_at TEXT DEFAULT (datetime('now')))`);
const account = db.prepare('SELECT * FROM admins WHERE lower(username)=lower(?)').get(username);
if (!account) {
  console.error(`No admin account with username "${username}".`);
  process.exit(1);
}
if (!account.active) {
  console.error(`Admin account "${username}" is deactivated; reactivate it first.`);
  process.exit(1);
}
db.prepare('DELETE FROM admin_password_resets WHERE admin_id=? AND used_at IS NULL').run(account.id);
const token = crypto.randomBytes(32).toString('base64url');
const expiresAt = Date.now() + 60 * 60 * 1000;
const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
db.prepare('INSERT INTO admin_password_resets(admin_id,token_hash,expires_at) VALUES(?,?,?)')
  .run(account.id, tokenHash, expiresAt);
const link = `${base}/reset-password?token=${encodeURIComponent(token)}`;
console.log(`One-time password reset link for admin "${account.username}" (expires ${new Date(expiresAt).toISOString()}):`);
console.log(link);
if (!base) console.log('No PUBLIC_URL/--url given: prepend your Agentyr address to the path above.');
console.log('Open it and set the new password yourself. It works once; existing logins end when it is used.');
