# Email Sorter

AI-powered CLI tool that sorts your Gmail inbox into organized labels using Claude.

## How It Works

1. Connects to your Gmail account via OAuth2
2. Fetches unprocessed emails from your inbox
3. Sends subject + sender to Claude for classification (only sends the body if needed)
4. Applies `AutoSort/*` labels based on the classification
5. Logs every action for auditing and undo support

### Labels

| Label | What goes here |
|-------|---------------|
| `AutoSort/Receipts` | Purchase confirmations, order updates, invoices |
| `AutoSort/Health` | Medical, pharmacy, fitness, health insurance |
| `AutoSort/Finance` | Bank statements, bills, investment updates |
| `AutoSort/Newsletters` | Marketing, subscriptions, digests |
| `AutoSort/Personal` | Messages from real people |
| `AutoSort/NeedsReview` | Anything the model isn't confident about |

## Setup

### 1. Prerequisites

- Node.js 18+
- A Google Cloud project with the Gmail API enabled
- An Anthropic API key

### 2. Google Cloud OAuth Setup

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project (or select an existing one)
3. Enable the **Gmail API**: APIs & Services → Library → search "Gmail API" → Enable
4. Create OAuth credentials:
   - APIs & Services → Credentials → Create Credentials → OAuth client ID
   - Application type: **Desktop app**
   - Download the JSON file
5. Save the downloaded file as `.credentials/oauth.json` in this directory

### 3. Classification Backend (choose one)

**Option A: Local model with Ollama (free, private — nothing leaves your machine)**

1. Install Ollama from https://ollama.com/download
2. Pull a model:
   ```bash
   ollama pull llama3.2
   ```
3. Run with `--local`:
   ```bash
   node dist/index.js --local
   ```

**Option B: Claude API (more accurate, requires API key)**

Set your API key as an environment variable:

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
```

Or on Windows:

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
```

### 4. Install & Build

```bash
npm install
npm run build
```

### 5. First Run

```bash
# Always starts in dry-run mode — shows what it WOULD do
node dist/index.js

# This will:
# 1. Open your browser for Gmail authorization
# 2. Create AutoSort/* labels in your Gmail
# 3. Process up to 10 emails and show proposed labels
# 4. NOT actually modify any emails
```

## Usage

```bash
# Dry-run mode (default) — see what would happen
email-sorter

# Apply labels for real
email-sorter --live

# Process more emails
email-sorter --live --limit 50

# Undo the last 5 actions
email-sorter --undo 5

# View sorting statistics
email-sorter --status

# See emails flagged for manual review
email-sorter --review

# Use local Ollama model (free, fully private)
email-sorter --local

# Use a specific local model
email-sorter --local --model mistral

# Debug mode
email-sorter --verbose

# Never send email body to any model
email-sorter --no-body

# Maximum privacy: local model + no body
email-sorter --local --no-body
```

## Configuration

Edit `config.json` to customize behavior:

```json
{
  "confidenceThreshold": 0.85,
  "defaultLimit": 10,
  "delayBetweenCallsMs": 500,
  "senderAllowlist": [
    {
      "email": "noreply@github.com",
      "label": "AutoSort/Newsletters"
    }
  ],
  "senderBlocklist": [
    "suspicious@example.com"
  ]
}
```

- **confidenceThreshold**: Minimum confidence to auto-sort (below this → NeedsReview)
- **defaultLimit**: Max emails to process per run
- **delayBetweenCallsMs**: Delay between API calls for rate limiting
- **senderAllowlist**: Skip AI classification for known senders
- **senderBlocklist**: Always flag these senders for review

## Security Features

### Encryption at Rest
- **Passphrase-protected**: On first run, you create an encryption passphrase
- **Encrypted OAuth tokens**: Gmail tokens stored with AES-256-GCM (not plaintext)
- **Encrypted action logs**: All log entries are individually encrypted
- **PBKDF2 key derivation**: 310,000 iterations (OWASP recommended) to resist brute force
- **Passphrase verification**: Uses timing-safe comparison to prevent timing attacks

### Data Minimization
- **Local-first classification**: Built-in pattern rules classify common emails (receipts, newsletters, finance, health) without any API call
- **Subject + sender only by default**: Claude only receives subject line and sender, not the email body
- **`--no-body` flag**: Hard-blocks email body from ever being sent to the API
- **Truncated bodies**: Even when body is sent, it's limited to 2000 characters

### Access Control
- **Locked-down directories**: `.credentials/` and `logs/` have restrictive file permissions (chmod 700 on Unix, icacls on Windows)
- **OAuth CSRF protection**: Random state parameter verified on callback to prevent auth injection
- **Minimal Gmail scopes**: Only gmail.readonly, gmail.labels, and gmail.modify — never gmail.full

### Operational Safety
- **Dry-run by default**: Nothing happens until you pass `--live`
- **No delete capability**: The code cannot delete or trash emails — only add/remove labels
- **Confidence threshold**: Low-confidence classifications go to NeedsReview
- **Encrypted audit log**: Every action logged for forensics and undo
- **Undo support**: Reverse any number of recent actions
- **Rate limiting**: Built-in delays between API calls
