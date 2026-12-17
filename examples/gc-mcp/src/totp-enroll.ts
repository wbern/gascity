// Enrollment for the spoken-TOTP step-up. Run it from a source checkout (it needs the dev dependency qrcode):
//   npm run totp:enroll -- --out <file> [--issuer "Gas City GC2"] [--account owner]   creates a NEW 0600 secret file (never overwrites)
//   npm run totp:enroll -- --show <file> [...]                                         shows an existing one again (a new phone)
// It prints the otpauth:// URI and a terminal QR code to THIS terminal only. Point GC_MCP_TOTP_SECRET_FILE at the file.
import { pathToFileURL } from "node:url";
import { loadTotpSecret, otpauthUri, writeNewSecret } from "./stepup.js";

export interface EnrollArgs { mode: "out" | "show"; file: string; issuer: string; account: string }
const LABEL = /^[\p{L}\p{N} ._()-]{1,64}$/u;

/** Parses argv (after the script name). Throws a usage message on anything unexpected. */
export function parseEnrollArgs(argv: string[]): EnrollArgs {
  const usage = "usage: totp-enroll (--out <new file> | --show <existing file>) [--issuer <name>] [--account <name>]";
  let mode: EnrollArgs["mode"] | undefined, file = "", issuer = "Gas City", account = "owner";
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    if ((argv[i] === "--out" || argv[i] === "--show") && v && !mode) { mode = argv[i] === "--out" ? "out" : "show"; file = v; i++; }
    else if (argv[i] === "--issuer" && v) { issuer = v; i++; }
    else if (argv[i] === "--account" && v) { account = v; i++; }
    else throw new Error(usage);
  }
  if (!mode) throw new Error(usage);
  if (!LABEL.test(issuer) || !LABEL.test(account)) throw new Error("--issuer and --account must be 1-64 letters, digits, spaces or ._()-");
  return { mode, file, issuer, account };
}

async function main() {
  const a = parseEnrollArgs(process.argv.slice(2));
  const secret = a.mode === "out" ? writeNewSecret(a.file) : loadTotpSecret(a.file);
  const uri = otpauthUri(secret, a.issuer, a.account);
  const { default: QRCode } = await import("qrcode");
  process.stdout.write(await QRCode.toString(uri, { type: "terminal", small: true }));
  process.stdout.write(`\n${uri}\n\nScan the code (or paste the URI) into the authenticator app.${a.mode === "out" ? ` Secret file: ${a.file} (0600).` : ""}\n`);
  process.stdout.write("Then clear this terminal's scrollback: the URI is the secret.\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(`totp-enroll: ${(e as Error).message}`); process.exit(2); });
