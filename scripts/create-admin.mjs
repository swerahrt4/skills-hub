#!/usr/bin/env node
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "../src/server.js";
import { hashPassword, openAuthDb, validateUsername } from "../src/auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

loadEnvFile();

function parseArgs(argv) {
  const out = { username: "admin", password: "" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--username" || argv[i] === "-u") out.username = argv[++i] || "admin";
    else if (argv[i] === "--password" || argv[i] === "-p") out.password = argv[++i] || "";
    else if (argv[i] === "--auth-db") out.authDb = argv[++i] || "";
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const username = validateUsername(args.username, { allowAdmin: true });
const generated = !args.password;
const password = args.password || crypto.randomBytes(18).toString("base64url");
const varDir = process.env.VAR_DIR ? path.resolve(ROOT_DIR, process.env.VAR_DIR) : path.join(ROOT_DIR, "var");
const authDbPath = args.authDb || process.env.AUTH_DB_PATH || path.join(varDir, "auth.db");

const db = openAuthDb(authDbPath);
const pwHash = hashPassword(password);
const existing = db.prepare("SELECT id, username FROM users WHERE username = ?").get(username);

if (existing) {
  db.prepare("UPDATE users SET password_hash = ?, role = 'admin', disabled = 0 WHERE id = ?").run(pwHash, existing.id);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(existing.id);
  console.log(`Updated admin account: ${username}`);
} else {
  db.prepare(`
    INSERT INTO users (username, password_hash, role, disabled, max_skills, created_at)
    VALUES (?, ?, 'admin', 0, 500, ?)
  `).run(username, pwHash, new Date().toISOString());
  console.log(`Created admin account: ${username}`);
}
db.close();

console.log(`ADMIN_USERNAME=${username}`);
if (generated) {
  console.log(`ADMIN_PASSWORD=${password}`);
} else {
  console.log("ADMIN_PASSWORD=(custom password applied)");
}
