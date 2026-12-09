// Print an scrypt1$... verifier for GC_MCP_OWNER_HASH. The passphrase is read
// from the terminal without echo, or from stdin when it is not a terminal (all
// of it, one trailing newline removed). It is never printed.
//
//   node scripts/hash-passphrase.mjs
//   printf '%s' "$PASS" | node scripts/hash-passphrase.mjs
import crypto from "node:crypto";
import readline from "node:readline";

const MIN = 12;

function fromTerminal() {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: true,
    });
    let muted = false;
    rl._writeToOutput = (s) => {
      if (!muted) process.stderr.write(s);
    };
    rl.question(`Owner passphrase (min ${MIN} chars): `, (pass) => {
      process.stderr.write("\n");
      rl.close();
      resolve(pass);
    });
    muted = true;
  });
}

async function fromPipe() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
}

const pass = process.stdin.isTTY ? await fromTerminal() : await fromPipe();
if (!pass) {
  console.error("gc-mcp: no passphrase given");
  process.exit(1);
}
if (pass.length < MIN) {
  console.error(`gc-mcp: the passphrase must be at least ${MIN} characters`);
  process.exit(1);
}
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1 });
console.log(`scrypt1$${salt.toString("base64url")}$${hash.toString("base64url")}`);
