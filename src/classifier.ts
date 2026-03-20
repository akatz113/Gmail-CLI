import Anthropic from "@anthropic-ai/sdk";
import { AutoSortLabel, Config, LABELS } from "./config";
import { classifyWithOllama } from "./ollama";

const MODEL = "claude-sonnet-4-20250514";

export interface ClassificationResult {
  label: AutoSortLabel;
  confidence: number;
  reasoning: string;
  source: "rules" | "local" | "claude";
}

const SYSTEM_PROMPT = `You are an email classification assistant. Your job is to categorize emails into one of these labels:

- AutoSort/Finance — completed transactions only: purchase confirmations, receipts, order updates, invoices, bills, bank statements, credit card alerts, payments, subscriptions, shipping notifications. The sender is confirming something that already happened.
- AutoSort/Health — medical appointments, pharmacy, fitness apps, health insurance
- AutoSort/Promotions — advertising, marketing emails, promotional content, digests, newsletters, sales/discount offers, coupons. The sender is trying to get you to buy or engage with something. Emails from retailers (clothing stores, brands, etc.) advertising products or sales go here, NOT in Finance.
- AutoSort/Personal — messages from real people (not automated systems), personal conversations
- AutoSort/Travel — confirmed bookings only: flight confirmations, hotel reservations, boarding passes, rental car confirmations, trip itineraries, check-in reminders. The sender is confirming a trip you already booked. Promotional emails from travel companies (hotel deals, flight sales, vacation packages) go in Promotions, NOT Travel.
- AutoSort/Social — social media notifications (Facebook, Instagram, LinkedIn, Twitter/X, Discord, Reddit)
- AutoSort/Work — job-related emails, HR, payroll, workplace tools (Slack, Teams), calendar invites from colleagues
- AutoSort/School — university emails, course announcements, Canvas/Blackboard, professor communications, academic deadlines, student organizations
- AutoSort/NeedsReview — anything you're not confident about

Respond with ONLY a JSON object in this exact format:
{"label": "AutoSort/CategoryName", "confidence": 0.95, "reasoning": "brief explanation"}

Rules:
- confidence must be a number between 0.0 and 1.0
- Be conservative: if unsure, use a lower confidence score
- The label MUST be one of the exact labels listed above
- Keep reasoning under 50 words

Key distinction — transactional vs marketing:
- Finance/Travel = transactional (a purchase was made, a bill is due, a flight is booked)
- Promotions = marketing (a sale is happening, here's a discount, check out this deal)
- If ANY company (retailer, airline, hotel, etc.) is advertising deals or trying to get you to buy something, that is Promotions — even if it mentions prices or travel destinations`;

// ── Local Rule-Based Classifier ──────────────────────────────────────────────

interface PatternRule {
  label: AutoSortLabel;
  senderPatterns: RegExp[];
  subjectPatterns: RegExp[];
}

const LOCAL_RULES: PatternRule[] = [
  {
    label: "AutoSort/Finance",
    senderPatterns: [
      /noreply@.*amazon/i,
      /no-reply@.*amazon/i,
      /shipment-tracking@amazon/i,
      /auto-confirm@amazon/i,
      /noreply@.*ebay/i,
      /noreply@.*etsy/i,
      /noreply@.*shopify/i,
      /noreply@.*stripe\.com/i,
      /noreply@.*paypal/i,
      /service@paypal/i,
      /noreply@.*uber\.com/i,
      /noreply@.*doordash/i,
      /noreply@.*grubhub/i,
      /receipts?@/i,
      /orders?@/i,
      /billing@/i,
      /invoice@/i,
      /alerts?@.*bank/i,
      /noreply@.*chase\.com/i,
      /noreply@.*wellsfargo/i,
      /no-reply@.*capitalone/i,
      /alerts?@.*citi/i,
      /noreply@.*americanexpress/i,
      /noreply@.*discover/i,
      /noreply@.*schwab/i,
      /noreply@.*fidelity/i,
      /noreply@.*vanguard/i,
      /noreply@.*robinhood/i,
      /noreply@.*venmo/i,
      /noreply@.*mint\.com/i,
      /statements?@/i,
    ],
    subjectPatterns: [
      /order\s*(confirmation|confirmed|shipped|delivered)/i,
      /your\s*(order|receipt|invoice|purchase)/i,
      /payment\s*(confirmation|received|processed|due|reminder)/i,
      /shipping\s*(confirmation|update|notification)/i,
      /delivery\s*(confirmation|update|notification)/i,
      /invoice\s*#/i,
      /receipt\s*(for|from)/i,
      /statement\s*(ready|available|is ready)/i,
      /account\s*(alert|summary|update|statement)/i,
      /balance\s*(update|alert|notification)/i,
      /bill\s*(due|reminder|payment|is due)/i,
      /credit\s*(score|card|limit)/i,
      /transaction\s*(alert|notification)/i,
      /direct\s*deposit/i,
      /subscription\s*(confirmation|renewed|receipt)/i,
    ],
  },
  {
    label: "AutoSort/Health",
    senderPatterns: [
      /noreply@.*mycharr?t/i,
      /noreply@.*patient/i,
      /no-reply@.*health/i,
      /noreply@.*pharmacy/i,
      /noreply@.*cvs/i,
      /noreply@.*walgreens/i,
      /noreply@.*kaiser/i,
      /noreply@.*unitedhealth/i,
      /noreply@.*cigna/i,
      /noreply@.*aetna/i,
      /noreply@.*anthem/i,
      /noreply@.*fitbit/i,
      /noreply@.*peloton/i,
    ],
    subjectPatterns: [
      /appointment\s*(reminder|confirmation|scheduled)/i,
      /prescription\s*(ready|refill|reminder)/i,
      /lab\s*results/i,
      /test\s*results/i,
      /health\s*(summary|update|reminder)/i,
      /your\s*(visit|appointment|doctor)/i,
      /medical\s*(records?|bill|statement)/i,
    ],
  },
  {
    label: "AutoSort/Promotions",
    senderPatterns: [
      /newsletter@/i,
      /digest@/i,
      /marketing@/i,
      /promotions?@/i,
      /news@/i,
      /noreply@.*substack/i,
      /noreply@.*mailchimp/i,
      /noreply@.*sendgrid/i,
      /noreply@.*constantcontact/i,
      /noreply@.*campaign/i,
    ],
    subjectPatterns: [
      /weekly\s*(digest|roundup|update|newsletter)/i,
      /daily\s*(digest|roundup|update|newsletter)/i,
      /monthly\s*(digest|roundup|update|newsletter)/i,
      /unsubscribe/i,
      /\[newsletter\]/i,
      /% off/i,
      /sale\s*(ends|starts|alert)/i,
      /limited\s*time/i,
      /exclusive\s*(offer|deal|discount)/i,
    ],
  },
  {
    label: "AutoSort/Travel",
    senderPatterns: [
      /noreply@.*airline/i,
      /noreply@.*united\.com/i,
      /noreply@.*delta\.com/i,
      /noreply@.*aa\.com/i,
      /noreply@.*southwest/i,
      /noreply@.*jetblue/i,
      /noreply@.*booking\.com/i,
      /noreply@.*airbnb/i,
      /noreply@.*expedia/i,
      /noreply@.*hotels?\.com/i,
      /noreply@.*kayak/i,
      /noreply@.*tripadvisor/i,
      /noreply@.*hertz/i,
      /noreply@.*enterprise/i,
      /noreply@.*lyft/i,
    ],
    subjectPatterns: [
      /flight\s*(confirmation|itinerary|update|reminder)/i,
      /boarding\s*pass/i,
      /hotel\s*(confirmation|reservation|booking)/i,
      /trip\s*(confirmation|itinerary|update)/i,
      /check.in\s*(reminder|confirmation)/i,
      /reservation\s*(confirmed|details)/i,
      /rental\s*(car|confirmation)/i,
    ],
  },
  {
    label: "AutoSort/Social",
    senderPatterns: [
      /noreply@.*facebook/i,
      /notification.*@.*facebook/i,
      /noreply@.*instagram/i,
      /noreply@.*twitter/i,
      /info@.*x\.com/i,
      /noreply@.*linkedin/i,
      /messages-noreply@.*linkedin/i,
      /noreply@.*reddit/i,
      /noreply@.*discord/i,
      /noreply@.*tiktok/i,
      /noreply@.*snapchat/i,
      /noreply@.*pinterest/i,
      /noreply@.*youtube/i,
    ],
    subjectPatterns: [
      /new\s*(follower|connection|friend\s*request)/i,
      /mentioned\s*you/i,
      /tagged\s*you/i,
      /sent\s*you\s*a\s*message/i,
      /commented\s*on/i,
      /liked\s*your/i,
      /shared\s*a\s*post/i,
    ],
  },
  {
    label: "AutoSort/School",
    senderPatterns: [
      /\.edu$/i,
      /@.*\.edu>/i,
      /noreply@.*canvas/i,
      /noreply@.*blackboard/i,
      /noreply@.*instructure/i,
      /noreply@.*turnitin/i,
      /noreply@.*gradescope/i,
      /noreply@.*piazza/i,
      /noreply@.*chegg/i,
    ],
    subjectPatterns: [
      /assignment\s*(due|posted|graded|submitted)/i,
      /course\s*(announcement|update|notification)/i,
      /grade\s*(posted|updated|available)/i,
      /class\s*(cancelled|canceled|update|reminder)/i,
      /lecture\s*(notes?|update|cancelled)/i,
      /syllabus/i,
      /enrollment/i,
      /financial\s*aid/i,
      /tuition/i,
      /registrar/i,
    ],
  },
];

/**
 * Try to classify using local pattern rules before calling the API.
 * Returns null if no rule matches confidently.
 */
export function classifyLocal(
  subject: string,
  sender: string
): ClassificationResult | null {
  for (const rule of LOCAL_RULES) {
    const senderMatch = rule.senderPatterns.some((p) => p.test(sender));
    const subjectMatch = rule.subjectPatterns.some((p) => p.test(subject));

    // Both match — high confidence
    if (senderMatch && subjectMatch) {
      return {
        label: rule.label,
        confidence: 0.95,
        reasoning: `Local rule: sender and subject both match ${rule.label} patterns`,
        source: "local",
      };
    }

    // Sender match alone — moderate confidence
    if (senderMatch) {
      return {
        label: rule.label,
        confidence: 0.8,
        reasoning: `Local rule: sender matches ${rule.label} pattern`,
        source: "local",
      };
    }

    // Subject match alone — lower confidence, still useful
    if (subjectMatch) {
      return {
        label: rule.label,
        confidence: 0.75,
        reasoning: `Local rule: subject matches ${rule.label} pattern`,
        source: "local",
      };
    }
  }

  return null;
}

// ── Claude API Classifier ────────────────────────────────────────────────────

export interface ClassifyOptions {
  verbose?: boolean;
  noBody?: boolean;
  useLocal?: boolean;
  ollamaModel?: string;
}

export async function classifyEmail(
  subject: string,
  sender: string,
  body: string | null,
  config: Config,
  options: ClassifyOptions = {}
): Promise<ClassificationResult> {
  const { verbose = false, noBody = false, useLocal = false, ollamaModel } =
    options;

  // Step 1: Try local pattern rules first (no model, no network)
  const localResult = classifyLocal(subject, sender);
  if (localResult && localResult.confidence >= config.confidenceThreshold) {
    if (verbose) {
      console.log(
        `\nLocal classification: "${subject}" -> ${localResult.label} (${localResult.confidence})`
      );
    }
    return localResult;
  }

  // Step 2: Try sender rules from config
  const senderResult = checkSenderRules(sender, config);
  if (senderResult) {
    if (verbose) {
      console.log(
        `\nSender rule match: "${subject}" -> ${senderResult.label}`
      );
    }
    return senderResult;
  }

  // Step 3: Model-based classification
  let result: ClassificationResult;

  if (useLocal) {
    // Ollama — everything stays on the machine
    result = await classifyWithOllama(
      subject,
      sender,
      noBody ? null : body,
      ollamaModel,
      undefined,
      verbose
    );
  } else {
    // Claude API
    const client = new Anthropic();
    let userMessage = `Classify this email:\nFrom: ${sender}\nSubject: ${subject}`;

    if (verbose) {
      console.log(`\nClassifying via Claude: "${subject}" from ${sender}`);
    }

    result = await callClaude(client, userMessage, verbose);

    // Retry with body if low confidence and allowed
    if (result.confidence < 0.7 && body && !noBody) {
      if (verbose) {
        console.log(
          `Low confidence (${result.confidence}), retrying with email body...`
        );
      }
      const truncatedBody = body.slice(0, 2000);
      userMessage += `\n\nEmail body (truncated):\n${truncatedBody}`;
      result = await callClaude(client, userMessage, verbose);
    } else if (result.confidence < 0.7 && noBody) {
      if (verbose) {
        console.log(
          `Low confidence (${result.confidence}), but --no-body flag prevents sending email body`
        );
      }
    }
  }

  // Apply confidence threshold
  if (result.confidence < config.confidenceThreshold) {
    if (verbose) {
      console.log(
        `Confidence ${result.confidence} below threshold ${config.confidenceThreshold}, routing to NeedsReview`
      );
    }
    return {
      label: "AutoSort/NeedsReview",
      confidence: result.confidence,
      reasoning: `Below threshold (${result.confidence} < ${config.confidenceThreshold}). Original: ${result.reasoning}`,
      source: result.source,
    };
  }

  return result;
}

async function callClaude(
  client: Anthropic,
  userMessage: string,
  verbose: boolean
): Promise<ClassificationResult> {
  try {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 256,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userMessage }],
    });

    const text =
      response.content[0].type === "text" ? response.content[0].text : "";

    if (verbose) {
      console.log(`Claude response: ${text}`);
    }

    return parseClassification(text);
  } catch (err) {
    console.error("Anthropic API error:", err);
    return {
      label: "AutoSort/NeedsReview",
      confidence: 0,
      reasoning: `API error: ${err instanceof Error ? err.message : String(err)}`,
      source: "claude",
    };
  }
}

function parseClassification(text: string): ClassificationResult {
  try {
    const jsonMatch = text.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) {
      throw new Error("No JSON object found in response");
    }

    const parsed = JSON.parse(jsonMatch[0]);

    const label = parsed.label as string;
    if (!LABELS.includes(label as AutoSortLabel)) {
      return {
        label: "AutoSort/NeedsReview",
        confidence: 0,
        reasoning: `Invalid label from model: "${label}"`,
        source: "claude",
      };
    }

    const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
    const reasoning = String(parsed.reasoning || "No reasoning provided");

    return {
      label: label as AutoSortLabel,
      confidence,
      reasoning,
      source: "claude",
    };
  } catch (err) {
    return {
      label: "AutoSort/NeedsReview",
      confidence: 0,
      reasoning: `Failed to parse classification: ${err instanceof Error ? err.message : String(err)}`,
      source: "claude",
    };
  }
}

/**
 * Check sender against allowlist/blocklist before calling the API.
 */
export function checkSenderRules(
  sender: string,
  config: Config
): ClassificationResult | null {
  const senderLower = sender.toLowerCase();

  for (const blocked of config.senderBlocklist) {
    if (senderLower.includes(blocked.toLowerCase())) {
      return {
        label: "AutoSort/NeedsReview",
        confidence: 1.0,
        reasoning: `Sender matches blocklist rule: "${blocked}"`,
        source: "rules",
      };
    }
  }

  for (const rule of config.senderAllowlist) {
    if (senderLower.includes(rule.email.toLowerCase())) {
      return {
        label: rule.label,
        confidence: 1.0,
        reasoning: `Sender matches allowlist rule: "${rule.email}" → ${rule.label}`,
        source: "rules",
      };
    }
  }

  return null;
}
