import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { CREDENTIALS_DIR } from "./config";

const ALGORITHM = "aes-256-gcm";
const KEY_LENGTH = 32;
const IV_LENGTH = 16;
const SALT_LENGTH = 32;
const TAG_LENGTH = 16;
const PBKDF2_ITERATIONS = 310_000; // OWASP recommendation for PBKDF2-SHA256

const KEY_HASH_PATH = path.join(CREDENTIALS_DIR, ".keyhash");

interface EncryptedPayload {
  salt: string; // hex
  iv: string; // hex
  tag: string; // hex
  data: string; // hex
}

/**
 * Derive a 256-bit key from a passphrase using PBKDF2.
 */
function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.pbkdf2Sync(
    passphrase,
    salt,
    PBKDF2_ITERATIONS,
    KEY_LENGTH,
    "sha256"
  );
}

/**
 * Encrypt a string with AES-256-GCM using a passphrase.
 */
export function encrypt(plaintext: string, passphrase: string): string {
  const salt = crypto.randomBytes(SALT_LENGTH);
  const key = deriveKey(passphrase, salt);
  const iv = crypto.randomBytes(IV_LENGTH);

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf-8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  const payload: EncryptedPayload = {
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
    data: encrypted.toString("hex"),
  };

  return JSON.stringify(payload);
}

/**
 * Decrypt an AES-256-GCM encrypted string using a passphrase.
 */
export function decrypt(encryptedJson: string, passphrase: string): string {
  const payload: EncryptedPayload = JSON.parse(encryptedJson);

  const salt = Buffer.from(payload.salt, "hex");
  const iv = Buffer.from(payload.iv, "hex");
  const tag = Buffer.from(payload.tag, "hex");
  const data = Buffer.from(payload.data, "hex");

  const key = deriveKey(passphrase, salt);

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString("utf-8");
}

/**
 * Read an encrypted file and return the decrypted contents.
 */
export function readEncryptedFile(
  filePath: string,
  passphrase: string
): string {
  const raw = fs.readFileSync(filePath, "utf-8");
  return decrypt(raw, passphrase);
}

/**
 * Encrypt and write contents to a file.
 */
export function writeEncryptedFile(
  filePath: string,
  contents: string,
  passphrase: string
): void {
  const encrypted = encrypt(contents, passphrase);
  fs.writeFileSync(filePath, encrypted, "utf-8");
}

/**
 * Append an encrypted line to a JSONL file.
 * Each line is independently encrypted so the file can be appended to.
 */
export function appendEncryptedLine(
  filePath: string,
  line: string,
  passphrase: string
): void {
  const encrypted = encrypt(line, passphrase);
  // Each encrypted payload is one line (no newlines in JSON)
  fs.appendFileSync(filePath, encrypted + "\n", "utf-8");
}

/**
 * Read all encrypted lines from a JSONL file.
 */
export function readEncryptedLines(
  filePath: string,
  passphrase: string
): string[] {
  if (!fs.existsSync(filePath)) return [];
  const content = fs.readFileSync(filePath, "utf-8").trim();
  if (!content) return [];

  const lines = content.split("\n").filter((l) => l.trim());
  const results: string[] = [];

  for (const line of lines) {
    try {
      results.push(decrypt(line, passphrase));
    } catch {
      // Skip corrupted lines rather than crashing
      console.error("Warning: skipping corrupted log entry");
    }
  }

  return results;
}

/**
 * Store a hash of the passphrase so we can verify it on subsequent runs
 * without storing the passphrase itself.
 */
export function storePassphraseHash(passphrase: string): void {
  const salt = crypto.randomBytes(32);
  const hash = crypto.pbkdf2Sync(passphrase, salt, 310_000, 32, "sha256");
  const payload = {
    salt: salt.toString("hex"),
    hash: hash.toString("hex"),
  };
  fs.writeFileSync(KEY_HASH_PATH, JSON.stringify(payload), "utf-8");
}

/**
 * Verify a passphrase against the stored hash.
 */
export function verifyPassphrase(passphrase: string): boolean {
  if (!fs.existsSync(KEY_HASH_PATH)) return true; // No hash stored yet

  const payload = JSON.parse(fs.readFileSync(KEY_HASH_PATH, "utf-8"));
  const salt = Buffer.from(payload.salt, "hex");
  const expectedHash = Buffer.from(payload.hash, "hex");
  const actualHash = crypto.pbkdf2Sync(passphrase, salt, 310_000, 32, "sha256");

  return crypto.timingSafeEqual(expectedHash, actualHash);
}

export function hasStoredPassphraseHash(): boolean {
  return fs.existsSync(KEY_HASH_PATH);
}

/**
 * Prompt the user for their passphrase via stdin.
 */
export async function promptPassphrase(
  message: string = "Enter encryption passphrase: "
): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    // Disable echo for password input
    if (process.stdin.isTTY) {
      process.stdout.write(message);
      const stdin = process.stdin;
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding("utf-8");

      let password = "";
      const onData = (ch: string) => {
        const c = ch.toString();
        if (c === "\n" || c === "\r" || c === "\u0004") {
          stdin.setRawMode(false);
          stdin.removeListener("data", onData);
          stdin.pause();
          rl.close();
          process.stdout.write("\n");
          resolve(password);
        } else if (c === "\u0003") {
          // Ctrl+C
          process.exit(1);
        } else if (c === "\u007f" || c === "\b") {
          // Backspace
          if (password.length > 0) {
            password = password.slice(0, -1);
          }
        } else {
          password += c;
        }
      };
      stdin.on("data", onData);
    } else {
      // Non-TTY fallback (piped input)
      rl.question(message, (answer) => {
        rl.close();
        resolve(answer);
      });
    }
  });
}

/**
 * Get or create the encryption passphrase.
 * On first run, prompts to create one. On subsequent runs, prompts and verifies.
 */
export async function getPassphrase(): Promise<string> {
  if (!hasStoredPassphraseHash()) {
    console.log("\n🔐 First-time setup: create an encryption passphrase.");
    console.log(
      "   This encrypts your Gmail tokens and action logs at rest.\n"
    );

    const pass1 = await promptPassphrase("Create passphrase: ");
    if (pass1.length < 8) {
      console.error("Passphrase must be at least 8 characters.");
      process.exit(1);
    }
    const pass2 = await promptPassphrase("Confirm passphrase: ");

    if (pass1 !== pass2) {
      console.error("Passphrases do not match.");
      process.exit(1);
    }

    storePassphraseHash(pass1);
    console.log("Passphrase set.\n");
    return pass1;
  }

  const passphrase = await promptPassphrase("Enter encryption passphrase: ");
  if (!verifyPassphrase(passphrase)) {
    console.error("Incorrect passphrase.");
    process.exit(1);
  }

  return passphrase;
}
