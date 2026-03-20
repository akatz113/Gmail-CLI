#!/usr/bin/env node

import * as child_process from "child_process";
import * as path from "path";
import { loadConfig, ensureDirectories, Config } from "./config";
import {
  authenticate,
  ensureLabels,
  fetchUnprocessedEmails,
  applyLabel,
  removeLabel,
  EmailMessage,
} from "./gmail";
import {
  classifyEmail,
  ClassificationResult,
} from "./classifier";
import {
  logAction,
  getRecentLiveActions,
  getStats,
  getNeedsReview,
  setLoggerPassphrase,
} from "./logger";
import { getPassphrase } from "./crypto";
import { checkOllamaAvailable } from "./ollama";
import { OAuth2Client } from "google-auth-library";

// ── Arg Parsing ──────────────────────────────────────────────────────────────

interface CliArgs {
  live: boolean;
  limit: number | null;
  undo: number | null;
  status: boolean;
  review: boolean;
  verbose: boolean;
  noBody: boolean;
  local: boolean;
  model: string | null;
}

function parseArgs(): CliArgs {
  const args = process.argv.slice(2);
  const result: CliArgs = {
    live: false,
    limit: null,
    undo: null,
    status: false,
    review: false,
    verbose: false,
    noBody: false,
    local: false,
    model: null,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--live":
        result.live = true;
        break;
      case "--limit":
        result.limit = parseInt(args[++i], 10);
        if (isNaN(result.limit) || result.limit < 1) {
          console.error("--limit requires a positive number");
          process.exit(1);
        }
        break;
      case "--undo":
        result.undo = parseInt(args[++i], 10);
        if (isNaN(result.undo) || result.undo < 1) {
          console.error("--undo requires a positive number");
          process.exit(1);
        }
        break;
      case "--status":
        result.status = true;
        break;
      case "--review":
        result.review = true;
        break;
      case "--verbose":
        result.verbose = true;
        break;
      case "--no-body":
        result.noBody = true;
        break;
      case "--local":
        result.local = true;
        break;
      case "--model":
        result.model = args[++i];
        if (!result.model) {
          console.error("--model requires a model name (e.g. llama3.2, mistral)");
          process.exit(1);
        }
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        console.error(`Unknown flag: ${args[i]}`);
        printHelp();
        process.exit(1);
    }
  }

  // --model implies --local
  if (result.model && !result.local) {
    result.local = true;
  }

  return result;
}

function printHelp(): void {
  console.log(`
email-sorter — AI-powered Gmail email organizer

Usage:
  email-sorter                     Dry-run mode, show what would happen
  email-sorter --live              Apply labels for real
  email-sorter --live --limit 50   Process up to 50 emails
  email-sorter --undo 5            Undo the last 5 live actions
  email-sorter --status            Show sorting statistics
  email-sorter --review            List emails in NeedsReview

Flags:
  --live           Actually apply labels (default is dry-run)
  --limit N        Max emails to process (default: 10)
  --undo N         Undo the last N live label actions
  --status         Show stats summary
  --review         Show NeedsReview emails
  --local          Use local Ollama model instead of Claude API
  --model NAME     Ollama model to use (default: llama3.2, implies --local)
  --no-body        Never send email body to the model
  --verbose        Show detailed debug output
  --help, -h       Show this help message

Security:
  All tokens and logs are encrypted at rest with your passphrase.
  Use --local to keep all email data on your machine (requires Ollama).
  Use --no-body to prevent email body from being sent to any model.
  Local pattern rules classify common emails without any model at all.
`);
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function runStatus(): Promise<void> {
  const stats = getStats();

  if (stats.total === 0) {
    console.log("No actions logged yet. Run the sorter first!");
    return;
  }

  console.log("\n--- Email Sorter Statistics ---\n");
  console.log(`Total processed: ${stats.total}`);
  console.log(`  Dry-run: ${stats.dryRun}`);
  console.log(`  Live:    ${stats.live}\n`);

  console.log("By category:");
  for (const [label, count] of Object.entries(stats.byCategory).sort(
    (a, b) => b[1] - a[1]
  )) {
    console.log(`  ${label}: ${count}`);
  }

  console.log("\nConfidence distribution:");
  console.log(`  High (>=0.85): ${stats.byConfidence.high}`);
  console.log(`  Medium (0.5-0.85): ${stats.byConfidence.medium}`);
  console.log(`  Low (<0.5): ${stats.byConfidence.low}`);
}

async function runReview(): Promise<void> {
  const items = getNeedsReview();

  if (items.length === 0) {
    console.log("No emails in NeedsReview. Everything is sorted!");
    return;
  }

  console.log(`\nEmails needing review: ${items.length}\n`);
  for (const item of items) {
    console.log(`  ID: ${item.emailId}`);
    console.log(`  Subject: ${item.subject}`);
    console.log(`  From: ${item.sender}`);
    console.log(`  Confidence: ${item.confidence}`);
    console.log(`  Reason: ${item.reasoning}`);
    console.log(`  Mode: ${item.dryRun ? "dry-run" : "live"}`);
    console.log("");
  }
}

async function runUndo(
  count: number,
  auth: OAuth2Client,
  verbose: boolean
): Promise<void> {
  const actions = getRecentLiveActions(count);

  if (actions.length === 0) {
    console.log("No live actions to undo.");
    return;
  }

  console.log(`\nUndoing ${actions.length} action(s)...\n`);
  const labelMap = await ensureLabels(auth, verbose);

  for (const action of actions.reverse()) {
    if (!action.assignedLabel) continue;

    const labelId = labelMap.get(action.assignedLabel);
    if (!labelId) {
      console.error(`Label ID not found for ${action.assignedLabel}, skipping`);
      continue;
    }

    try {
      await removeLabel(auth, action.emailId, labelId, verbose);
      console.log(
        `  Removed "${action.assignedLabel}" from: ${action.subject}`
      );

      logAction({
        timestamp: new Date().toISOString(),
        emailId: action.emailId,
        subject: action.subject,
        sender: action.sender,
        assignedLabel: action.assignedLabel,
        confidence: action.confidence,
        reasoning: `Undo of action from ${action.timestamp}`,
        dryRun: false,
        action: "undo",
      });
    } catch (err) {
      console.error(`  Failed to undo ${action.emailId}:`, err);
    }
  }

  console.log("\nUndo complete.");
}

// ── Main Sort Logic ──────────────────────────────────────────────────────────

async function runSort(
  live: boolean,
  limit: number,
  config: Config,
  auth: OAuth2Client,
  verbose: boolean,
  noBody: boolean,
  useLocal: boolean,
  ollamaModel: string | null
): Promise<void> {
  const mode = live ? "LIVE" : "DRY-RUN";
  const backend = useLocal ? `local (${ollamaModel ?? "llama3.2"})` : "Claude API";
  console.log(`\nRunning in ${mode} mode (limit: ${limit}, backend: ${backend})`);
  if (noBody) {
    console.log("  [--no-body] Email bodies will NOT be sent to the model.");
  }
  if (useLocal) {
    console.log("  [--local] All classification happens on your machine.");
  }
  console.log("");

  if (!live) {
    console.log(
      "  This is a dry run. No emails will be modified.\n" +
        "  Use --live to apply labels for real.\n"
    );
  }

  const labelMap = await ensureLabels(auth, verbose);
  if (verbose) {
    console.log(`Label map: ${JSON.stringify([...labelMap.entries()])}\n`);
  }

  const emails = await fetchUnprocessedEmails(auth, limit, verbose);

  if (emails.length === 0) {
    console.log("No unprocessed emails found. Inbox is sorted!");
    return;
  }

  console.log(`Found ${emails.length} email(s) to process:\n`);

  let localCount = 0;
  let apiCount = 0;

  const results: Array<{
    email: EmailMessage;
    classification: ClassificationResult;
  }> = [];

  for (let i = 0; i < emails.length; i++) {
    const email = emails[i];

    if (i > 0) {
      await sleep(config.delayBetweenCallsMs);
    }

    let classification: ClassificationResult;

    try {
      classification = await classifyEmail(
        email.subject,
        email.sender,
        noBody ? null : email.body,
        config,
        {
          verbose,
          noBody,
          useLocal,
          ollamaModel: ollamaModel ?? undefined,
        }
      );
    } catch (err) {
      console.error(`  Failed to classify "${email.subject}":`, err);
      classification = {
        label: "AutoSort/NeedsReview",
        confidence: 0,
        reasoning: `Classification error: ${err instanceof Error ? err.message : String(err)}`,
        source: "claude",
      };
    }

    if (classification.source === "local" || classification.source === "rules") {
      localCount++;
    } else {
      apiCount++;
    }

    results.push({ email, classification });

    const prefix = live ? "  [LIVE]" : "  [DRY]";
    const srcTag =
      classification.source === "local"
        ? " (local)"
        : classification.source === "rules"
          ? " (rule)"
          : " (claude)";
    console.log(
      `${prefix} "${email.subject}"\n` +
        `       From: ${email.sender}\n` +
        `       -> ${classification.label} (confidence: ${classification.confidence.toFixed(2)})${srcTag}\n` +
        `       Reason: ${classification.reasoning}\n`
    );

    if (live) {
      const labelId = labelMap.get(classification.label);
      if (labelId) {
        try {
          await applyLabel(auth, email.id, labelId, verbose);
        } catch (err) {
          console.error(
            `  Failed to apply label to "${email.subject}":`,
            err
          );
        }
      } else {
        console.error(
          `  Label ID not found for "${classification.label}"`
        );
      }
    }

    logAction({
      timestamp: new Date().toISOString(),
      emailId: email.id,
      subject: email.subject,
      sender: email.sender,
      assignedLabel: classification.label,
      confidence: classification.confidence,
      reasoning: classification.reasoning,
      dryRun: !live,
      action:
        classification.label === "AutoSort/NeedsReview" ? "review" : "label",
    });
  }

  // Summary
  console.log("─".repeat(50));
  console.log(`\nProcessed ${results.length} email(s) in ${mode} mode.`);
  console.log(`  Classified locally: ${localCount}`);
  console.log(`  Sent to Claude API: ${apiCount}\n`);

  const byCat: Record<string, number> = {};
  for (const { classification } of results) {
    byCat[classification.label] = (byCat[classification.label] ?? 0) + 1;
  }
  for (const [label, count] of Object.entries(byCat).sort(
    (a, b) => b[1] - a[1]
  )) {
    console.log(`  ${label}: ${count}`);
  }
  console.log("");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Dependency Audit ─────────────────────────────────────────────────────────

function runDependencyAudit(): void {
  console.log("Running dependency security audit...");
  const projectRoot = path.resolve(__dirname, "..");

  try {
    const result = child_process.execSync("npm audit --json", {
      cwd: projectRoot,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });

    const audit = JSON.parse(result);
    const vulnCount = audit.metadata?.vulnerabilities ?? {};
    const critical = vulnCount.critical ?? 0;
    const high = vulnCount.high ?? 0;
    const moderate = vulnCount.moderate ?? 0;

    if (critical > 0 || high > 0) {
      console.error(
        `\nSECURITY WARNING: Found ${critical} critical and ${high} high severity vulnerabilities.`
      );
      console.error(
        "Run 'npm audit' for details. Refusing to proceed until these are resolved.\n"
      );
      process.exit(1);
    }

    if (moderate > 0) {
      console.warn(
        `Warning: ${moderate} moderate vulnerability(s) found. Run 'npm audit' for details.`
      );
    } else {
      console.log("Dependency audit passed — no known vulnerabilities.\n");
    }
  } catch (err) {
    // npm audit exits with non-zero when vulnerabilities are found
    if (err && typeof err === "object" && "stdout" in err) {
      try {
        const audit = JSON.parse((err as { stdout: string }).stdout);
        const vulnCount = audit.metadata?.vulnerabilities ?? {};
        const critical = vulnCount.critical ?? 0;
        const high = vulnCount.high ?? 0;
        const moderate = vulnCount.moderate ?? 0;

        if (critical > 0 || high > 0) {
          console.error(
            `\nSECURITY WARNING: Found ${critical} critical and ${high} high severity vulnerabilities.`
          );
          console.error(
            "Run 'npm audit' for details. Refusing to proceed until these are resolved.\n"
          );
          process.exit(1);
        }

        if (moderate > 0) {
          console.warn(
            `Warning: ${moderate} moderate vulnerability(s) found. Run 'npm audit' for details.`
          );
        }
        return;
      } catch {
        // Fall through to generic warning
      }
    }

    console.warn(
      "Warning: Could not run dependency audit. Proceeding with caution.\n"
    );
  }
}

// ── Entry Point ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs();
  ensureDirectories();

  runDependencyAudit();

  const config = loadConfig();

  // All commands require the passphrase for encrypted logs/tokens
  const passphrase = await getPassphrase();
  setLoggerPassphrase(passphrase);

  if (args.status) {
    await runStatus();
    return;
  }

  if (args.review) {
    await runReview();
    return;
  }

  // Everything else needs Gmail auth
  console.log("Authenticating with Gmail...");
  let auth: OAuth2Client;
  try {
    auth = await authenticate(passphrase);
  } catch (err) {
    console.error("\nAuthentication failed:", err);
    console.error(
      "\nMake sure you have set up OAuth credentials. See README.md for instructions."
    );
    process.exit(1);
  }

  if (args.undo !== null) {
    await runUndo(args.undo, auth, args.verbose);
    return;
  }

  // Resolve local mode: CLI flag overrides config
  const useLocal = args.local || config.useLocal;
  const ollamaModel = args.model ?? config.ollamaModel;

  // Verify Ollama is available if using local mode
  if (useLocal) {
    console.log(`Checking Ollama availability (model: ${ollamaModel})...`);
    const check = await checkOllamaAvailable(ollamaModel);
    if (!check.available) {
      console.error(`\n${check.error}`);
      process.exit(1);
    }
    console.log("Ollama is ready.\n");
  }

  const limit = args.limit ?? config.defaultLimit;
  await runSort(
    args.live,
    limit,
    config,
    auth,
    args.verbose,
    args.noBody,
    useLocal,
    ollamaModel
  );
}

main().catch((err) => {
  console.error("\nFatal error:", err);
  process.exit(1);
});
