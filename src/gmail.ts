import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import * as url from "url";
import * as crypto from "crypto";
import { google, gmail_v1 } from "googleapis";
import { OAuth2Client } from "google-auth-library";
import { CREDENTIALS_DIR, LABELS } from "./config";
import { readEncryptedFile, writeEncryptedFile } from "./crypto";

const SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.labels",
  "https://www.googleapis.com/auth/gmail.modify",
];

const TOKEN_PATH = path.join(CREDENTIALS_DIR, "token.enc");
const OAUTH_PATH = path.join(CREDENTIALS_DIR, "oauth.json");

export interface EmailMessage {
  id: string;
  threadId: string;
  subject: string;
  sender: string;
  snippet: string;
  body: string;
  labelIds: string[];
  internalDate: string;
}

/**
 * Load OAuth2 client credentials from disk.
 * The user must place their downloaded Google Cloud OAuth JSON at .credentials/oauth.json
 */
function loadOAuthCredentials(): {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
} {
  if (!fs.existsSync(OAUTH_PATH)) {
    throw new Error(
      `OAuth credentials not found at ${OAUTH_PATH}\n\n` +
        "To set up Gmail API access:\n" +
        "1. Go to https://console.cloud.google.com/apis/credentials\n" +
        "2. Create an OAuth 2.0 Client ID (type: Desktop App)\n" +
        "3. Download the JSON file\n" +
        '4. Save it as ".credentials/oauth.json" in the email-sorter directory\n'
    );
  }

  const raw = JSON.parse(fs.readFileSync(OAUTH_PATH, "utf-8"));
  const creds = raw.installed || raw.web;
  if (!creds) {
    throw new Error(
      "Invalid OAuth credentials file. Expected 'installed' or 'web' key."
    );
  }

  return {
    clientId: creds.client_id,
    clientSecret: creds.client_secret,
    redirectUri: creds.redirect_uris?.[0] || "http://localhost:3000/callback",
  };
}

/**
 * Authenticate with Gmail via OAuth2.
 * Opens browser for consent on first run, then caches the token (encrypted).
 */
export async function authenticate(passphrase: string): Promise<OAuth2Client> {
  const { clientId, clientSecret, redirectUri } = loadOAuthCredentials();

  const oauth2Client = new google.auth.OAuth2(
    clientId,
    clientSecret,
    "http://localhost:3000/callback"
  );

  // Check for cached encrypted token
  if (fs.existsSync(TOKEN_PATH)) {
    try {
      const tokenJson = readEncryptedFile(TOKEN_PATH, passphrase);
      const token = JSON.parse(tokenJson);
      oauth2Client.setCredentials(token);

      // Refresh if expired
      if (token.expiry_date && token.expiry_date < Date.now()) {
        console.log("Token expired, refreshing...");
        try {
          const { credentials } = await oauth2Client.refreshAccessToken();
          oauth2Client.setCredentials(credentials);
          writeEncryptedFile(
            TOKEN_PATH,
            JSON.stringify(credentials),
            passphrase
          );
        } catch (err) {
          console.log("Failed to refresh token, re-authenticating...");
          return authorizeInteractively(oauth2Client, passphrase);
        }
      }

      return oauth2Client;
    } catch (err) {
      console.error("Failed to decrypt token file:", err);
      console.log("Re-authenticating...");
      return authorizeInteractively(oauth2Client, passphrase);
    }
  }

  return authorizeInteractively(oauth2Client, passphrase);
}

async function authorizeInteractively(
  oauth2Client: OAuth2Client,
  passphrase: string
): Promise<OAuth2Client> {
  const state = crypto.randomBytes(32).toString("hex");

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: SCOPES,
    prompt: "consent",
    state,
  });

  console.log("\nAuthorize this app by visiting this URL:\n");
  console.log(authUrl);
  console.log("\nWaiting for authorization...\n");

  const code = await waitForAuthCode(state);

  const { tokens } = await oauth2Client.getToken(code);
  oauth2Client.setCredentials(tokens);

  if (!fs.existsSync(CREDENTIALS_DIR)) {
    fs.mkdirSync(CREDENTIALS_DIR, { recursive: true });
  }
  writeEncryptedFile(TOKEN_PATH, JSON.stringify(tokens), passphrase);
  console.log("Authentication successful! Token saved (encrypted).\n");

  return oauth2Client;
}

function waitForAuthCode(expectedState: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const parsedUrl = url.parse(req.url || "", true);
      const code = parsedUrl.query.code as string | undefined;
      const returnedState = parsedUrl.query.state as string | undefined;

      if (code && returnedState === expectedState) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<h1>Authorization successful!</h1><p>You can close this tab and return to the terminal.</p>"
        );
        server.close();
        resolve(code);
      } else if (code && returnedState !== expectedState) {
        res.writeHead(403, { "Content-Type": "text/html" });
        res.end(
          "<h1>Authorization rejected.</h1><p>State mismatch — possible CSRF attack.</p>"
        );
        server.close();
        reject(
          new Error(
            "OAuth state parameter mismatch. Authorization rejected for security."
          )
        );
      } else {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end("<h1>Authorization failed.</h1><p>No code received.</p>");
        server.close();
        reject(new Error("No authorization code received"));
      }
    });

    server.listen(3000, () => {
      console.log("Listening on http://localhost:3000 for OAuth callback...");
    });

    // Timeout after 2 minutes
    setTimeout(() => {
      server.close();
      reject(new Error("Authorization timed out after 2 minutes"));
    }, 120_000);
  });
}

function getGmailClient(auth: OAuth2Client): gmail_v1.Gmail {
  return google.gmail({ version: "v1", auth });
}

/**
 * Ensure all AutoSort/* labels exist in Gmail. Creates any that are missing.
 */
export async function ensureLabels(
  auth: OAuth2Client,
  verbose: boolean = false
): Promise<Map<string, string>> {
  const gmail = getGmailClient(auth);
  const labelMap = new Map<string, string>();

  const res = await gmail.users.labels.list({ userId: "me" });
  const existing = res.data.labels || [];

  for (const label of existing) {
    if (label.name && label.id) {
      labelMap.set(label.name, label.id);
    }
  }

  for (const labelName of LABELS) {
    if (!labelMap.has(labelName)) {
      if (verbose) console.log(`Creating label: ${labelName}`);
      try {
        const created = await gmail.users.labels.create({
          userId: "me",
          requestBody: {
            name: labelName,
            labelListVisibility: "labelShow",
            messageListVisibility: "show",
          },
        });
        if (created.data.id) {
          labelMap.set(labelName, created.data.id);
        }
      } catch (err) {
        console.error(`Failed to create label "${labelName}":`, err);
      }
    } else {
      if (verbose) console.log(`Label exists: ${labelName}`);
    }
  }

  return labelMap;
}

/**
 * Fetch unprocessed emails from the inbox.
 * "Unprocessed" = in INBOX and not already labeled with any AutoSort/* label.
 */
export async function fetchUnprocessedEmails(
  auth: OAuth2Client,
  limit: number,
  verbose: boolean = false
): Promise<EmailMessage[]> {
  const gmail = getGmailClient(auth);
  const emails: EmailMessage[] = [];

  // Get label IDs for AutoSort labels to exclude already-processed emails
  const labelMap = await ensureLabels(auth);
  const autoSortLabelIds = new Set(
    LABELS.map((l) => labelMap.get(l)).filter(Boolean)
  );

  if (verbose) console.log(`Fetching up to ${limit} unprocessed emails...`);

  const listRes = await gmail.users.messages.list({
    userId: "me",
    labelIds: ["INBOX"],
    maxResults: limit * 2, // Fetch extra to account for already-processed ones
  });

  const messages = listRes.data.messages || [];

  for (const msg of messages) {
    if (emails.length >= limit) break;
    if (!msg.id) continue;

    try {
      const detail = await gmail.users.messages.get({
        userId: "me",
        id: msg.id,
        format: "full",
      });

      const headers = detail.data.payload?.headers || [];
      const labelIds = detail.data.labelIds || [];

      // Skip if already has an AutoSort label
      if (labelIds.some((id) => autoSortLabelIds.has(id))) {
        if (verbose) console.log(`Skipping already-processed: ${msg.id}`);
        continue;
      }

      const subject =
        headers.find((h) => h.name?.toLowerCase() === "subject")?.value ||
        "(no subject)";
      const sender =
        headers.find((h) => h.name?.toLowerCase() === "from")?.value ||
        "(unknown sender)";

      const body = extractBody(detail.data.payload);

      emails.push({
        id: msg.id,
        threadId: detail.data.threadId || "",
        subject,
        sender,
        snippet: detail.data.snippet || "",
        body,
        labelIds,
        internalDate: detail.data.internalDate || "",
      });
    } catch (err) {
      console.error(`Failed to fetch email ${msg.id}:`, err);
    }
  }

  if (verbose) console.log(`Found ${emails.length} unprocessed emails.`);
  return emails;
}

function extractBody(
  payload: gmail_v1.Schema$MessagePart | undefined
): string {
  if (!payload) return "";

  // Direct body
  if (payload.body?.data) {
    return Buffer.from(payload.body.data, "base64").toString("utf-8");
  }

  // Multipart — look for text/plain first, then text/html
  if (payload.parts) {
    const textPart = payload.parts.find(
      (p) => p.mimeType === "text/plain" && p.body?.data
    );
    if (textPart?.body?.data) {
      return Buffer.from(textPart.body.data, "base64").toString("utf-8");
    }

    const htmlPart = payload.parts.find(
      (p) => p.mimeType === "text/html" && p.body?.data
    );
    if (htmlPart?.body?.data) {
      const html = Buffer.from(htmlPart.body.data, "base64").toString("utf-8");
      // Strip HTML tags for classification
      return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    }

    // Recurse into nested multipart
    for (const part of payload.parts) {
      const nested = extractBody(part);
      if (nested) return nested;
    }
  }

  return "";
}

/**
 * Apply a label to an email message.
 * Does NOT remove from inbox — just adds the AutoSort label.
 */
export async function applyLabel(
  auth: OAuth2Client,
  emailId: string,
  labelId: string,
  verbose: boolean = false
): Promise<void> {
  const gmail = getGmailClient(auth);

  await gmail.users.messages.modify({
    userId: "me",
    id: emailId,
    requestBody: {
      addLabelIds: [labelId],
    },
  });

  if (verbose) console.log(`Applied label ${labelId} to email ${emailId}`);
}

/**
 * Remove a label from an email (used for undo).
 */
export async function removeLabel(
  auth: OAuth2Client,
  emailId: string,
  labelId: string,
  verbose: boolean = false
): Promise<void> {
  const gmail = getGmailClient(auth);

  await gmail.users.messages.modify({
    userId: "me",
    id: emailId,
    requestBody: {
      removeLabelIds: [labelId],
    },
  });

  if (verbose) console.log(`Removed label ${labelId} from email ${emailId}`);
}
