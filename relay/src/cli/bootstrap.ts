import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { loadConfig, prepareDatabase } from "../app.ts";
import { ApiKeys } from "../packages/keys/index.ts";
import { Ledger } from "../packages/ledger/index.ts";
import { usdToNano } from "../packages/money/index.ts";

/**
 * Sets up an account and an API key in one step, for self-hosted installs and scripts.
 *
 *   bun run bootstrap --email you@example.com [--password …] [--key-name vane] [--grant-usd 5] [--key-only | --no-key]
 *
 * Creates the user if missing (printing a generated password when none is given), optionally grants credit,
 * and creates a new API key unless --no-key is given. With --key-only, prints just the key, for capture by a script.
 */
const { values } = parseArgs({
  options: {
    email: { type: "string" },
    password: { type: "string" },
    "key-name": { type: "string", default: "default" },
    "grant-usd": { type: "string" },
    "key-only": { type: "boolean", default: false },
    "no-key": { type: "boolean", default: false },
  },
});
if (!values.email) {
  console.error("Usage: bun run bootstrap --email you@example.com [--password …] [--key-name name] [--grant-usd 5] [--key-only]");
  process.exit(1);
}
const keyOnly = values["key-only"] === true;
const say = (msg: string) => {
  if (!keyOnly) console.log(msg);
};

const config = loadConfig();
const db = await prepareDatabase({ ...config, autoMigrate: true });
const ledger = new Ledger(db);
const keys = new ApiKeys(db);

const email = values.email.toLowerCase();
let [user] = await db`select id from users where email = ${email}`;
if (!user) {
  const password = values.password ?? randomBytes(12).toString("base64url");
  [user] = await db`insert into users (email, password_hash) values (${email}, ${await Bun.password.hash(password)}) returning id`;
  say(`Created account ${email}${values.password ? "" : ` with password: ${password}`}`);
} else say(`Using existing account ${email}`);
const userId = Number(user.id);
await ledger.openAccount(userId);

if (values["grant-usd"]) {
  await ledger.credit(userId, usdToNano(values["grant-usd"]), { kind: "adjustment", note: "Granted by bootstrap" });
  say(`Granted $${values["grant-usd"]} of credit`);
}

if (values["no-key"]) {
  await db.close();
  process.exit(0);
}
const keyName = values["key-name"] ?? "default";
const { secret } = await keys.create(userId, keyName);
if (keyOnly) console.log(secret);
else console.log(`API key "${keyName}": ${secret}\n(Shown once. Store it now.)`);
await db.close();
