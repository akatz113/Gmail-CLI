import * as http from "http";
import { AutoSortLabel, LABELS } from "./config";
import { ClassificationResult } from "./classifier";

const DEFAULT_HOST = "http://localhost:11434";
const DEFAULT_MODEL = "llama3.2";

const SYSTEM_PROMPT = `You are an email classification assistant. Categorize emails into EXACTLY one of these labels:

- AutoSort/Finance — completed transactions only: purchase confirmations, receipts, order updates, invoices, bills, bank statements, credit card alerts, payments, subscriptions, shipping notifications. The sender is confirming something that already happened.
- AutoSort/Health — medical appointments, pharmacy, fitness apps, health insurance
- AutoSort/Promotions — advertising, marketing emails, promotional content, digests, newsletters, sales/discount offers, coupons. The sender is trying to get you to buy or engage with something. Emails from retailers advertising products or sales go here, NOT in Finance.
- AutoSort/Personal — messages from real people (not automated systems), personal conversations
- AutoSort/Travel — confirmed bookings only: flight confirmations, hotel reservations, boarding passes, rental car confirmations, trip itineraries, check-in reminders. The sender is confirming a trip you already booked. Promotional emails from travel companies (hotel deals, flight sales, vacation packages) go in Promotions, NOT Travel.
- AutoSort/Social — social media notifications (Facebook, Instagram, LinkedIn, Twitter/X, Discord, Reddit)
- AutoSort/Work — job-related emails, HR, payroll, workplace tools (Slack, Teams), calendar invites from colleagues
- AutoSort/School — university emails, course announcements, Canvas/Blackboard, professor communications, academic deadlines, student organizations
- AutoSort/NeedsReview — anything you're not confident about

Key distinction — transactional vs marketing:
- Finance/Travel = transactional (a purchase was made, a bill is due, a flight is booked)
- Promotions = marketing (a sale is happening, here's a discount, check out this deal)
- If ANY company (retailer, airline, hotel, etc.) is advertising deals or trying to get you to buy something, that is Promotions — even if it mentions prices or travel destinations

You MUST respond with ONLY a JSON object in this EXACT format, nothing else:
{"label": "AutoSort/CategoryName", "confidence": 0.95, "reasoning": "brief explanation"}`;

interface OllamaResponse {
  model: string;
  message: { role: string; content: string };
  done: boolean;
}

/**
 * Check if Ollama is running and the model is available.
 */
export async function checkOllamaAvailable(
  model: string = DEFAULT_MODEL,
  host: string = DEFAULT_HOST
): Promise<{ available: boolean; error?: string }> {
  try {
    const response = await ollamaRequest(host, "/api/tags", "GET");
    const data = JSON.parse(response);
    const models: Array<{ name: string }> = data.models || [];
    const found = models.some(
      (m) => m.name === model || m.name === `${model}:latest`
    );

    if (!found) {
      const available = models.map((m) => m.name).join(", ");
      return {
        available: false,
        error:
          `Model "${model}" not found. Available: ${available || "none"}.\n` +
          `Run: ollama pull ${model}`,
      };
    }

    return { available: true };
  } catch {
    return {
      available: false,
      error:
        "Cannot connect to Ollama. Make sure it's running.\n" +
        "Install from https://ollama.com/download, then run: ollama serve",
    };
  }
}

/**
 * Classify an email using a local Ollama model.
 */
export async function classifyWithOllama(
  subject: string,
  sender: string,
  body: string | null,
  model: string = DEFAULT_MODEL,
  host: string = DEFAULT_HOST,
  verbose: boolean = false
): Promise<ClassificationResult> {
  let userMessage = `Classify this email:\nFrom: ${sender}\nSubject: ${subject}`;

  if (verbose) {
    console.log(`\nClassifying via Ollama (${model}): "${subject}" from ${sender}`);
  }

  let result = await callOllama(userMessage, model, host, verbose);

  // If low confidence and we have a body, retry with more context
  if (result.confidence < 0.7 && body) {
    if (verbose) {
      console.log(
        `Low confidence (${result.confidence}), retrying with email body...`
      );
    }
    const truncatedBody = body.slice(0, 1500); // Smaller limit for local models
    userMessage += `\n\nEmail body (truncated):\n${truncatedBody}`;
    result = await callOllama(userMessage, model, host, verbose);
  }

  return result;
}

async function callOllama(
  userMessage: string,
  model: string,
  host: string,
  verbose: boolean
): Promise<ClassificationResult> {
  try {
    const requestBody = JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userMessage },
      ],
      stream: false,
      options: {
        temperature: 0.1, // Low temperature for consistent classification
      },
    });

    const response = await ollamaRequest(
      host,
      "/api/chat",
      "POST",
      requestBody
    );
    const data: OllamaResponse = JSON.parse(response);
    const text = data.message?.content || "";

    if (verbose) {
      console.log(`Ollama response: ${text}`);
    }

    return parseOllamaClassification(text);
  } catch (err) {
    console.error("Ollama API error:", err);
    return {
      label: "AutoSort/NeedsReview",
      confidence: 0,
      reasoning: `Ollama error: ${err instanceof Error ? err.message : String(err)}`,
      source: "local",
    };
  }
}

function parseOllamaClassification(text: string): ClassificationResult {
  try {
    // Extract JSON from response — local models sometimes add extra text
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
        reasoning: `Invalid label from local model: "${label}"`,
        source: "local",
      };
    }

    // Local models tend to be overconfident — cap at 0.9
    const rawConfidence = Math.max(
      0,
      Math.min(1, Number(parsed.confidence) || 0)
    );
    const confidence = Math.min(rawConfidence, 0.9);
    const reasoning = String(parsed.reasoning || "No reasoning provided");

    return {
      label: label as AutoSortLabel,
      confidence,
      reasoning,
      source: "local",
    };
  } catch (err) {
    return {
      label: "AutoSort/NeedsReview",
      confidence: 0,
      reasoning: `Failed to parse local model output: ${err instanceof Error ? err.message : String(err)}`,
      source: "local",
    };
  }
}

/**
 * Raw HTTP request to Ollama — no external dependencies needed.
 */
function ollamaRequest(
  host: string,
  path: string,
  method: string,
  body?: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, host);

    const options: http.RequestOptions = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method,
      headers: {
        "Content-Type": "application/json",
      },
      timeout: 120_000, // Local models can be slow
    };

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          reject(new Error(`Ollama returned ${res.statusCode}: ${data}`));
        }
      });
    });

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Ollama request timed out (120s)"));
    });

    if (body) {
      req.write(body);
    }
    req.end();
  });
}
