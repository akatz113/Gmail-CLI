import * as fs from "fs";
import { LOG_FILE, LOGS_DIR, AutoSortLabel } from "./config";
import { appendEncryptedLine, readEncryptedLines } from "./crypto";

export interface ActionLog {
  timestamp: string;
  emailId: string;
  subject: string;
  sender: string;
  assignedLabel: AutoSortLabel | null;
  confidence: number;
  reasoning: string;
  dryRun: boolean;
  action: "label" | "skip" | "review" | "undo";
  previousLabels?: string[];
}

/** Passphrase must be set before logging. Injected from main. */
let _passphrase: string | null = null;

export function setLoggerPassphrase(passphrase: string): void {
  _passphrase = passphrase;
}

function getPassphrase(): string {
  if (!_passphrase) {
    throw new Error("Logger passphrase not set. Call setLoggerPassphrase first.");
  }
  return _passphrase;
}

function ensureLogDir(): void {
  if (!fs.existsSync(LOGS_DIR)) {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
  }
}

export function logAction(entry: ActionLog): void {
  ensureLogDir();
  const line = JSON.stringify(entry);
  appendEncryptedLine(LOG_FILE, line, getPassphrase());
}

export function readLogs(): ActionLog[] {
  if (!fs.existsSync(LOG_FILE)) {
    return [];
  }

  const lines = readEncryptedLines(LOG_FILE, getPassphrase());
  return lines
    .map((line) => {
      try {
        return JSON.parse(line) as ActionLog;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is ActionLog => entry !== null);
}

export function getRecentLiveActions(count: number): ActionLog[] {
  const logs = readLogs();
  return logs
    .filter((l) => !l.dryRun && l.action === "label")
    .slice(-count);
}

export function getStats(): {
  total: number;
  byCategory: Record<string, number>;
  byConfidence: { high: number; medium: number; low: number };
  dryRun: number;
  live: number;
} {
  const logs = readLogs();
  const byCategory: Record<string, number> = {};
  let high = 0;
  let medium = 0;
  let low = 0;
  let dryRun = 0;
  let live = 0;

  for (const log of logs) {
    if (log.action === "undo") continue;

    const label = log.assignedLabel ?? "skipped";
    byCategory[label] = (byCategory[label] ?? 0) + 1;

    if (log.confidence >= 0.85) high++;
    else if (log.confidence >= 0.5) medium++;
    else low++;

    if (log.dryRun) dryRun++;
    else live++;
  }

  return {
    total: logs.filter((l) => l.action !== "undo").length,
    byCategory,
    byConfidence: { high, medium, low },
    dryRun,
    live,
  };
}

export function getNeedsReview(): ActionLog[] {
  const logs = readLogs();
  return logs.filter(
    (l) => l.assignedLabel === "AutoSort/NeedsReview" && l.action !== "undo"
  );
}
