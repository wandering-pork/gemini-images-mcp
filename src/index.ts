#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ASPECT_RATIOS, generateImage, geminiUsage } from "./gemini.js";
import { usageSummary } from "./usage.js";

const server = new McpServer({ name: "gemini-images", version: "0.1.0" });

server.registerTool(
  "generate_image",
  {
    title: "Generate image with Gemini",
    description:
      "Generates an image with Nano Banana in the user's own Gemini account (gemini.google.com, using their subscription allowance, no API cost) and saves the full-size file(s) into output_dir. " +
      "Each call starts a new Gemini chat, so put everything the image needs into the prompt. Takes about 15–60 seconds. " +
      "Pick output_dir from the current project's conventions (e.g. its assets or images folder) and pass it as an absolute path.",
    inputSchema: {
      prompt: z.string().min(1).describe("Full image prompt. Each call is a fresh chat with no memory of earlier images."),
      output_dir: z.string().min(1).describe("Absolute folder to save into, e.g. /path/to/project/assets. Created if missing."),
      filename: z
        .string()
        .optional()
        .describe("Base file name without extension. Defaults to a slug of the prompt. Never overwrites: adds -2, -3."),
      aspect_ratio: z.enum(ASPECT_RATIOS).optional().describe("Image shape. Omit to let Gemini choose (usually 1:1)."),
    },
  },
  async ({ prompt, output_dir, filename, aspect_ratio }) => {
    try {
      const r = await generateImage({ prompt, outputDir: output_dir, filename, aspectRatio: aspect_ratio });
      const lines = r.files.length
        ? [`Saved ${r.files.length} image(s) in ${r.seconds.toFixed(0)}s:`, ...r.files.map((f) => `- ${f}`)]
        : [`No image was generated (${r.seconds.toFixed(0)}s). Gemini said:`, r.message ?? "(no text)"];
      lines.push(...r.notes.map((n) => `Note: ${n}`), `Gemini chat: ${r.chatUrl}`);
      if (r.usage) lines.push(`Gemini usage: ${r.usage}`);
      return { content: [{ type: "text", text: lines.join("\n") }], isError: r.files.length === 0 };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Image generation failed: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      };
    }
  },
);

server.registerTool(
  "image_usage",
  {
    title: "Gemini image usage",
    description:
      "Shows the user's real Gemini allowance from Gemini's Usage limits page (% used and reset times for the current window and the week), plus this tool's own log of images generated.",
    inputSchema: {},
  },
  async () => {
    let live: string;
    try {
      live = await geminiUsage();
    } catch (err) {
      live = `Couldn't read Gemini's usage page: ${err instanceof Error ? err.message : String(err)}`;
    }
    return { content: [{ type: "text", text: `Gemini usage limits: ${live}\n\nThis tool's log:\n${usageSummary()}` }] };
  },
);

await server.connect(new StdioServerTransport());
