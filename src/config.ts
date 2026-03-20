import * as fs from "fs";
import * as path from "path";
import * as child_process from "child_process";

export const LABELS = [
  "AutoSort/Finance",
  "AutoSort/Health",
  "AutoSort/Promotions",
  "AutoSort/Personal",
  "AutoSort/Travel",
  "AutoSort/Social",
  "AutoSort/Work",
  "AutoSort/School",
  "AutoSort/NeedsReview",
] as const;

export type AutoSortLabel = (typeof LABELS)[number];

export interface SenderRule {
  email: string;
  label: AutoSortLabel;
}

export interface Config {
  confidenceThreshold: number;
  defaultLimit: number;
  delayBetweenCallsMs: number;
  useLocal: boolean;
  ollamaModel: string;
  senderAllowlist: SenderRule[];
  senderBlocklist: string[];
}

const DEFAULT_CONFIG: Config = {
  confidenceThreshold: 0.85,
  defaultLimit: 10,
  delayBetweenCallsMs: 500,
  useLocal: true,
  ollamaModel: "llama3.2",
  senderAllowlist: [],
  senderBlocklist: [],
};

const PROJECT_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(PROJECT_ROOT, "config.json");

export const CREDENTIALS_DIR = path.join(PROJECT_ROOT, ".credentials");
export const LOGS_DIR = path.join(PROJECT_ROOT, "logs");
export const LOG_FILE = path.join(LOGS_DIR, "actions.jsonl");

export function loadConfig(): Config {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.log("No config.json found, using defaults.");
    return { ...DEFAULT_CONFIG };
  }

  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    return {
      confidenceThreshold:
        parsed.confidenceThreshold ?? DEFAULT_CONFIG.confidenceThreshold,
      defaultLimit: parsed.defaultLimit ?? DEFAULT_CONFIG.defaultLimit,
      delayBetweenCallsMs:
        parsed.delayBetweenCallsMs ?? DEFAULT_CONFIG.delayBetweenCallsMs,
      useLocal: parsed.useLocal ?? DEFAULT_CONFIG.useLocal,
      ollamaModel: parsed.ollamaModel ?? DEFAULT_CONFIG.ollamaModel,
      senderAllowlist: Array.isArray(parsed.senderAllowlist)
        ? parsed.senderAllowlist
        : [],
      senderBlocklist: Array.isArray(parsed.senderBlocklist)
        ? parsed.senderBlocklist
        : [],
    };
  } catch (err) {
    console.error("Failed to parse config.json, using defaults:", err);
    return { ...DEFAULT_CONFIG };
  }
}

export function ensureDirectories(): void {
  for (const dir of [CREDENTIALS_DIR, LOGS_DIR]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    lockDownPermissions(dir);
  }
}

/**
 * Restrict directory permissions to the current user only.
 * On Unix: chmod 700. On Windows: the user's home directory already
 * provides user-level isolation, and tokens/logs are encrypted at rest,
 * so we skip icacls to avoid permission inheritance issues.
 */
function lockDownPermissions(dirPath: string): void {
  if (process.platform === "win32") {
    // Windows user directories are already access-controlled.
    // Our encryption at rest is the primary protection layer here.
    return;
  }

  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    console.warn(
      `Warning: Could not lock down permissions on ${dirPath}. ` +
        "Ensure only your user account can access this directory."
    );
  }
}
