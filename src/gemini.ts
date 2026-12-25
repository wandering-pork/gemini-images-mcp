import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { logUsage, looksBusy, looksLikeLimit } from "./usage.js";

// A dedicated, signed-in Chrome profile, exposed on a local debugging port.
const CDP_URL = process.env.GEMINI_CDP_URL ?? "http://127.0.0.1:9222";
// Optional: your own shortcut or script that starts Chrome with a debugging port. Overrides the built-in launch.
const CHROME_LAUNCHER = process.env.GEMINI_CHROME_LAUNCHER;
// Chrome refuses a debugging port on its default profile, so the built-in launch uses its own profile folder.
const CHROME_PROFILE = process.env.GEMINI_CHROME_PROFILE ?? join(homedir(), ".gemini-images-mcp", "chrome-profile");
const IMAGE_PAGE = "https://gemini.google.com/image";
const PROMPT_BOX = { name: "Enter a prompt for Gemini" } as const;

export const ASPECT_RATIOS = ["1:1", "9:16", "3:4", "4:3", "16:9"] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

export interface GenerateOptions {
  prompt: string;
  outputDir: string;
  filename?: string; // base name, no extension
  aspectRatio?: AspectRatio;
  newChat?: boolean; // start a fresh chat instead of continuing this session's one
  timeoutMs?: number;
}

export interface GenerateResult {
  files: string[];
  chatUrl: string;
  seconds: number;
  notes: string[];
  message?: string; // Gemini's text reply when it returned no image
  busy?: boolean; // that reply means "send it again", not a refusal or a limit
  usage?: string; // Gemini's own usage-limits summary, read after saving
}

const DEFAULT_TIMEOUT_MS = 300_000;
// When Gemini is only busy, the prompt is sent again. No new try starts once a call has taken this long.
const MAX_TRIES = 3;
const RETRY_WINDOW_MS = 240_000;
const CHAT_URL = /^https:\/\/gemini\.google\.com\/(u\/\d+\/)?app\/[0-9a-f]+/;
// The chat every prompt goes into. It lives as long as this process, so each client session gets its own.
// GEMINI_CHAT_URL continues an existing chat, for example after a restart.
let sessionChat: string | undefined = process.env.GEMINI_CHAT_URL;
// Long chats, and chats where Gemini keeps saying it is overloaded, tend to go on failing. Start over then.
const limit = (value: string | undefined, fallback: number) => (Number(value) >= 1 ? Number(value) : fallback);
const CHAT_MAX_PROMPTS = limit(process.env.GEMINI_CHAT_MAX_PROMPTS, 8);
const CHAT_MAX_FAILURES = limit(process.env.GEMINI_CHAT_MAX_FAILURES, 2);
let chatPrompts = 0;
let chatFailures = 0; // in a row

function leaveChat(): void {
  sessionChat = undefined;
  chatPrompts = 0;
  chatFailures = 0;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Gemini sometimes redirects mid-load, which aborts the first navigation; retry a couple of times.
async function gotoWithRetry(page: Page, url: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      return;
    } catch (err) {
      if (attempt >= 3 || !/ERR_ABORTED|interrupted|frame was detached/i.test(String(err))) throw err;
      await sleep(1500);
    }
  }
}

async function cdpReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

function findChrome(): string | undefined {
  if (process.env.GEMINI_CHROME_PATH) return process.env.GEMINI_CHROME_PATH;
  const candidates =
    process.platform === "win32"
      ? [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
          .filter(Boolean)
          .map((dir) => join(dir!, "Google", "Chrome", "Application", "chrome.exe"))
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return candidates.find((p) => existsSync(p));
}

function launchChrome(): string {
  const detached = { detached: true, stdio: "ignore" } as const;
  if (CHROME_LAUNCHER) {
    if (!existsSync(CHROME_LAUNCHER)) throw new Error(`GEMINI_CHROME_LAUNCHER points to ${CHROME_LAUNCHER}, which doesn't exist.`);
    if (process.platform === "win32") spawn("explorer.exe", [CHROME_LAUNCHER], detached).unref();
    else if (process.platform === "darwin") spawn("open", [CHROME_LAUNCHER], detached).unref();
    else spawn(CHROME_LAUNCHER, [], detached).unref();
    return CHROME_LAUNCHER;
  }
  const chrome = findChrome();
  if (!chrome) {
    throw new Error(
      `Chrome isn't reachable at ${CDP_URL} and Google Chrome wasn't found. Set GEMINI_CHROME_PATH to the Chrome executable, or start Chrome yourself with --remote-debugging-port.`,
    );
  }
  const port = new URL(CDP_URL).port || "9222";
  mkdirSync(CHROME_PROFILE, { recursive: true });
  spawn(
    chrome,
    [`--remote-debugging-port=${port}`, `--user-data-dir=${CHROME_PROFILE}`, "--no-first-run", "--no-default-browser-check", IMAGE_PAGE],
    detached,
  ).unref();
  return chrome;
}

async function ensureChrome(): Promise<void> {
  if (await cdpReachable()) return;
  const launched = launchChrome();
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    if (await cdpReachable()) return;
  }
  throw new Error(
    `Launched ${launched} but nothing answered at ${CDP_URL} after 30s. Close any other Chrome using that port and try again.`,
  );
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "image"
  );
}

function freePath(dir: string, base: string, ext: string): string {
  let p = join(dir, base + ext);
  for (let n = 2; existsSync(p); n++) p = join(dir, `${base}-${n}${ext}`);
  return p;
}

// Returns null on success, or the reason it couldn't set the ratio.
async function pickAspectRatio(page: Page, ratio: AspectRatio): Promise<string | null> {
  // Appears a few seconds after the page loads; its accessible name doesn't match getByRole, so use the label directly.
  const btn = page.locator('button[aria-label="Aspect ratio"]').first();
  const item = page.locator(`[role="menuitemradio"][aria-label="${ratio}"]`).first();
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await btn.waitFor({ state: "visible", timeout: 15_000 });
      await btn.click({ timeout: 5000 });
      await item.waitFor({ state: "visible", timeout: 5000 });
      await item.click({ timeout: 5000 });
      await page.waitForTimeout(300);
      return null;
    } catch (err) {
      await page.keyboard.press("Escape").catch(() => {});
      if (process.env.GEMINI_DEBUG_DIR) {
        await page.screenshot({ path: join(process.env.GEMINI_DEBUG_DIR, `aspect-fail-${attempt}.png`) }).catch(() => {});
        const info = await page
          .locator('button[aria-label="Aspect ratio"]')
          .evaluateAll((els) => els.map((e) => ({ vis: (e as HTMLElement).offsetParent !== null, r: e.getBoundingClientRect().toJSON() })))
          .catch((e) => String(e));
        console.error(`[aspect attempt ${attempt}]`, JSON.stringify(info), "visibilityState=", await page.evaluate(() => document.visibilityState));
      }
      if (attempt === 2) return (err instanceof Error ? err.message : String(err)).split("\n")[0];
      await page.waitForTimeout(1500);
    }
  }
  return "unknown";
}

// Sends what is in the prompt box. An empty box is the proof that it went: sometimes Enter does nothing.
async function sendPrompt(page: Page, box: Locator): Promise<void> {
  const sent = async () => {
    for (let i = 0; i < 10; i++) {
      await sleep(500);
      if ((await box.innerText()).trim() === "") return true;
    }
    return false;
  };
  await page.keyboard.press("Enter");
  if (await sent()) return;
  await page.getByRole("button", { name: /^send/i }).first().click({ timeout: 5000 }).catch(() => {});
  if (await sent()) return;
  throw new Error("The prompt stayed in Gemini's prompt box and wasn't sent. The page layout may have changed.");
}

class ReplyTimeout extends Error {}

// Waits until the newest reply is finished: images have loaded and no "Stop" button is showing.
// `earlier` is how many replies the chat had before the prompt was sent; those don't count.
async function waitForReply(page: Page, timeoutMs: number, earlier: number): Promise<{ images: number; text: string }> {
  const deadline = Date.now() + timeoutMs;
  let stableFor = 0;
  while (Date.now() < deadline) {
    await sleep(1500);
    const state = await page.evaluate((earlier) => {
      const replies = document.querySelectorAll("model-response");
      const last = replies.length > earlier ? (replies[replies.length - 1] as HTMLElement) : undefined;
      const busy = [...document.querySelectorAll("button")].some((b) =>
        /^stop/i.test(b.getAttribute("aria-label") ?? ""),
      );
      if (!last) return { started: false, busy, images: 0, pending: 0, text: "" };
      // Look at the picture itself: its class names change with Gemini's layout.
      const gen = [...last.querySelectorAll("generated-image")];
      const loaded = gen.filter((card) =>
        [...card.querySelectorAll("img")].some((img) => img.complete && img.naturalWidth > 200),
      );
      return {
        started: true,
        busy,
        images: loaded.length,
        pending: gen.length - loaded.length,
        text: (last.innerText ?? "").replace(/^Gemini said\s*/i, "").trim(),
      };
    }, earlier);
    if (!state.started || state.busy || state.pending > 0) {
      stableFor = 0;
      continue;
    }
    // Finished replies stay unchanged; require two quiet polls in a row (about 3s).
    stableFor++;
    if (stableFor >= 2 && (state.images > 0 || state.text.length > 0)) {
      return { images: state.images, text: state.text };
    }
  }
  throw new ReplyTimeout(`Gemini didn't finish replying within ${Math.round(timeoutMs / 1000)}s.`);
}

// Opens this session's chat and waits until its history has loaded and any earlier reply is finished.
// Returns how many replies it holds, or null if the chat can't be used any more.
async function openSessionChat(page: Page, url: string, timeoutMs: number): Promise<number | null> {
  await gotoWithRetry(page, url);
  try {
    await page.locator("model-response").first().waitFor({ timeout: 30_000 });
  } catch {
    return null;
  }
  const deadline = Date.now() + timeoutMs;
  let count = -1;
  let stableFor = 0;
  while (Date.now() < deadline) {
    await sleep(1000);
    const state = await page.evaluate(() => ({
      count: document.querySelectorAll("model-response").length,
      busy: [...document.querySelectorAll("button")].some((b) => /^stop/i.test(b.getAttribute("aria-label") ?? "")),
    }));
    stableFor = !state.busy && state.count === count ? stableFor + 1 : 0;
    count = state.count;
    if (stableFor >= 2) return count;
  }
  return null;
}

async function downloadImage(page: Page, index: number, target: (ext: string) => string): Promise<string> {
  const card = page.locator("model-response").last().locator("generated-image").nth(index);
  await card.scrollIntoViewIfNeeded();
  await card.hover();
  const downloadPromise = page.waitForEvent("download", { timeout: 60_000 });
  downloadPromise.catch(() => {}); // no unhandled rejection if a click below fails first
  // Depending on the layout, the button is on the picture or in its menu. Both appear a moment after the picture.
  const direct = card.locator('button[aria-label^="Download"]').first();
  const menu = card.getByRole("button", { name: "More options", exact: true }).first();
  await direct.or(menu).first().waitFor({ timeout: 30_000 });
  if (await direct.isVisible()) {
    await direct.click();
  } else {
    await menu.click();
    await page.getByRole("menuitem", { name: /^download/i }).first().click();
  }
  const download = await downloadPromise;
  const ext = extname(download.suggestedFilename()) || ".png";
  const path = target(ext);
  await download.saveAs(path);
  return path;
}

const USAGE_PAGE = "https://gemini.google.com/usage";

// Reads Gemini's own "Usage limits" page (the real allowance, as % used and reset times).
async function readUsagePage(page: Page): Promise<string> {
  await gotoWithRetry(page, USAGE_PAGE);
  await page.getByText(/% used/).first().waitFor({ timeout: 20_000 });
  const text = await page.evaluate(() => (document.querySelector("main") ?? document.body).innerText);
  const start = text.search(/Current usage/i);
  const block = (start >= 0 ? text.slice(start) : text)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && l !== "info")
    .filter((l) => !/upgrade|get \d+x more|\/month|^learn more$/i.test(l));
  const updated = text.match(/Updated [^\n]+/i)?.[0];
  return [block.join(" · "), updated].filter(Boolean).join(" (") + (updated ? ")" : "");
}

export async function geminiUsage(): Promise<string> {
  const job = queue.then(async () => {
    await ensureChrome();
    const browser = await chromium.connectOverCDP(CDP_URL);
    const page = await (browser.contexts()[0] ?? (await browser.newContext())).newPage();
    try {
      return await readUsagePage(page);
    } finally {
      await page.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  });
  queue = job.catch(() => {});
  return job;
}

async function run(opts: GenerateOptions): Promise<GenerateResult> {
  const started = Date.now();
  const notes: string[] = [];
  const outputDir = resolve(opts.outputDir);
  mkdirSync(outputDir, { recursive: true });

  await ensureChrome();
  const browser = await chromium.connectOverCDP(CDP_URL);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = await context.newPage();
  let stuck = false;
  try {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (opts.newChat) leaveChat();
    if (sessionChat && (chatPrompts >= CHAT_MAX_PROMPTS || chatFailures >= CHAT_MAX_FAILURES)) {
      notes.push(`Started a new chat: the last one had ${chatPrompts} prompts and ${chatFailures} failures in a row.`);
      leaveChat();
    }
    let earlier = 0;
    if (sessionChat) {
      const count = await openSessionChat(page, sessionChat, timeoutMs);
      if (count === null) {
        notes.push("This session's chat couldn't be opened, so a new one was started.");
        leaveChat();
      } else if (count >= CHAT_MAX_PROMPTS) {
        // Only for a chat this process didn't start (GEMINI_CHAT_URL).
        notes.push(`Started a new chat: the last one already had ${count} replies.`);
        leaveChat();
      } else {
        earlier = count;
      }
    }
    if (!sessionChat) await gotoWithRetry(page, IMAGE_PAGE);
    const box = page.getByRole("textbox", PROMPT_BOX);
    try {
      await box.waitFor({ state: "visible", timeout: 30_000 });
    } catch {
      if (/accounts\.google\.com/.test(page.url())) {
        throw new Error("The automation Chrome window isn't signed in to Google. Sign in to your Gemini account in that window, then retry.");
      }
      throw new Error(`Gemini's prompt box didn't appear (page: ${page.url()}). The page layout may have changed.`);
    }

    let prompt = opts.prompt.trim();
    // The prompt bar stays collapsed (no Aspect ratio / Format row) until the box has focus.
    await box.click();
    if (opts.aspectRatio && sessionChat) {
      // An ongoing chat has no aspect ratio control.
      prompt += `\n\nAspect ratio: ${opts.aspectRatio}.`;
    } else if (opts.aspectRatio) {
      const failure = await pickAspectRatio(page, opts.aspectRatio);
      if (failure) {
        prompt += `\n\nAspect ratio: ${opts.aspectRatio}.`;
        notes.push(`Couldn't set the aspect ratio control (${failure}); asked for ${opts.aspectRatio} in the prompt instead.`);
      }
    }

    await box.click();
    await box.fill(prompt);
    await sendPrompt(page, box);
    chatPrompts++;
    chatFailures++; // cleared again once there is a picture

    const reply = await waitForReply(page, timeoutMs, earlier);
    const chatUrl = page.url();
    if (CHAT_URL.test(chatUrl)) sessionChat = chatUrl;

    if (reply.images === 0) {
      const busy = looksBusy(reply.text);
      const limitHit = looksLikeLimit(reply.text);
      logUsage({
        ts: new Date().toISOString(), prompt: opts.prompt, outputDir, images: 0, ok: false,
        seconds: (Date.now() - started) / 1000, chatUrl, message: reply.text.slice(0, 1000), limitHit,
        error: limitHit ? "limit" : busy ? "busy" : "no image returned",
      });
      return {
        files: [], chatUrl, seconds: (Date.now() - started) / 1000,
        notes: [...notes, limitHit ? "Gemini's reply looks like a usage limit." : "Gemini replied without an image."],
        message: reply.text,
        busy,
      };
    }

    chatFailures = 0;
    const base = opts.filename ? opts.filename.replace(/\.[a-z0-9]+$/i, "") : slug(opts.prompt);
    const files: string[] = [];
    for (let i = 0; i < reply.images; i++) {
      const name = reply.images > 1 ? `${base}-${i + 1}` : base;
      files.push(await downloadImage(page, i, (ext) => freePath(outputDir, name, ext)));
    }

    const seconds = (Date.now() - started) / 1000;
    logUsage({ ts: new Date().toISOString(), prompt: opts.prompt, outputDir, images: files.length, ok: true, seconds, chatUrl });
    let usage: string | undefined;
    try {
      usage = await readUsagePage(page);
    } catch {
      notes.push("Couldn't read Gemini's usage page this time.");
    }
    return { files, chatUrl, seconds, notes, usage };
  } catch (err) {
    stuck = err instanceof ReplyTimeout;
    const message = err instanceof Error ? err.message : String(err);
    logUsage({
      ts: new Date().toISOString(), prompt: opts.prompt, outputDir, images: 0, ok: false,
      seconds: (Date.now() - started) / 1000, chatUrl: page.url(), error: message,
    });
    throw err;
  } finally {
    // Also after a failure or timeout: the chat exists as soon as the prompt was sent.
    const chat = page.url().match(CHAT_URL);
    if (chat) sessionChat = chat[0];
    // A reply that never ends blocks its chat for good, so the next prompt gets a new one.
    if (stuck) leaveChat();
    await page.close().catch(() => {});
    // Disconnects only; the user's Chrome and its other tabs stay open.
    await browser.close().catch(() => {});
  }
}

async function runWithRetries(opts: GenerateOptions): Promise<GenerateResult> {
  const started = Date.now();
  for (let attempt = 1; ; attempt++) {
    const result = await run(attempt === 1 ? opts : { ...opts, newChat: false });
    const elapsed = Date.now() - started;
    if (!result.busy || attempt >= MAX_TRIES || elapsed > RETRY_WINDOW_MS) {
      if (attempt > 1) result.notes.unshift(`Gemini was busy, so the prompt was sent ${attempt} times.`);
      return { ...result, seconds: elapsed / 1000 };
    }
    // An overloaded service needs a moment. The other hiccups are gone with the next message.
    await sleep(/overloaded|high load|unavailab/i.test(result.message ?? "") ? 45_000 : 3000);
  }
}

// One generation at a time: parallel prompts would fight over the same browser and look less human.
let queue: Promise<unknown> = Promise.resolve();
export function generateImage(opts: GenerateOptions): Promise<GenerateResult> {
  const job = queue.then(() => runWithRetries(opts));
  queue = job.catch(() => {});
  return job;
}
