import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// One central log for every project, kept next to the server (or wherever GEMINI_IMAGES_DATA points).
const DATA_DIR =
  process.env.GEMINI_IMAGES_DATA ?? join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const LOG = join(DATA_DIR, "usage.jsonl");

export interface UsageEntry {
  ts: string; // ISO time
  prompt: string;
  outputDir: string;
  images: number; // images saved by this run
  ok: boolean;
  seconds: number;
  chatUrl?: string;
  message?: string; // Gemini's text reply, kept when no image came back
  limitHit?: boolean; // Gemini's reply looked like a usage-limit message
  error?: string;
}

const LIMIT_RE = /\b(limit|quota)\b|reached|try again (later|tomorrow)|come back (later|tomorrow)|can't (create|generate) (more|any more)/i;

// Gemini was only busy or tripped over itself: the same prompt usually works when it is sent again.
// "Tool-call limit for this turn" belongs here too. It isn't the user's allowance.
const BUSY_RE =
  /overloaded|high load|temporar(y|ily) (unavailab|error)|tool[- ]calls?\b|image generation tool|encounter(ed|ing) an error|hard time fulfilling/i;

export function looksBusy(text: string | undefined): boolean {
  return !!text && BUSY_RE.test(text);
}

export function looksLikeLimit(text: string | undefined): boolean {
  return !!text && !looksBusy(text) && LIMIT_RE.test(text);
}

export function logUsage(entry: UsageEntry): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  appendFileSync(LOG, JSON.stringify(entry) + "\n", "utf8");
}

function readAll(): UsageEntry[] {
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as UsageEntry];
      } catch {
        return [];
      }
    });
}

export function usageSummary(): string {
  const all = readAll();
  const now = Date.now();
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const sum = (from: number) =>
    all.filter((e) => Date.parse(e.ts) >= from).reduce((n, e) => n + e.images, 0);

  const lastLimit = [...all].reverse().find((e) => e.limitHit);
  const lines = [
    `Images today (local time): ${sum(startOfToday.getTime())}`,
    `Images in the last 24 hours: ${sum(now - 24 * 3600e3)}`,
    `Images in the last 7 days: ${sum(now - 7 * 24 * 3600e3)}`,
    `Images all time (logged): ${all.reduce((n, e) => n + e.images, 0)}`,
    lastLimit
      ? `Last limit message: ${new Date(lastLimit.ts).toLocaleString()} — "${(lastLimit.message ?? "").slice(0, 300)}"`
      : "No limit message seen yet.",
    "",
    "Recent runs:",
    ...all
      .slice(-5)
      .reverse()
      .map(
        (e) =>
          `- ${new Date(e.ts).toLocaleString()} · ${e.ok ? `${e.images} image(s)` : "FAILED"} · ${e.prompt.slice(0, 70)}${e.error ? ` · ${e.error}` : ""}`,
      ),
    "",
    `Log file: ${LOG}`,
  ];
  return lines.join("\n");
}
