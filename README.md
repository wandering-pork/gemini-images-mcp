# gemini-images-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude Code (or any MCP client) generate images with **Nano Banana** through **your own Gemini account** at gemini.google.com, and save the full-size files straight into the project you're working in.

- **No API key, no per-image cost.** It uses the image allowance your Gemini plan already includes.
- **Full resolution.** It clicks Gemini's own Download button, so you get the original file (e.g. 2048×2048, 2688×1512), not a screenshot.
- **Saves into your project.** Claude picks the folder (`assets/`, `public/images/`, …) and a file name.
- **Knows your limits.** It reads Gemini's own *Usage limits* page and reports % used and when it resets.

> [!WARNING]
> This is an **unofficial** tool. It isn't affiliated with or endorsed by Google. It works by automating the Gemini website in a real Chrome window, so it can break whenever Google changes the page, and automated use may go against Google's terms of service. Use it with your own account, at your own risk, and at a human pace (it runs one image at a time on purpose).

## How it works

```
Claude Code ──MCP──▶ gemini-images-mcp ──CDP (port 9222)──▶ Chrome (dedicated profile, signed in)
                                                              └─ gemini.google.com/image
```

For each request the server opens a new tab in a dedicated Chrome profile and continues one Gemini chat, which it starts on the Images page the first time. Each Claude session gets its own chat, and a new one starts after 8 prompts or 2 failures in a row. It sets the aspect ratio, sends the prompt, waits for the image, then downloads it into the folder you asked for. Your other tabs are left alone.

## Requirements

- **Node.js 20+**
- **Google Chrome** (Windows, macOS or Linux)
- A **Google account with Gemini image generation**. The free tier works, with a smaller allowance than paid plans.
- An MCP client such as **Claude Code**, Claude Desktop or Cursor

## Install

```bash
git clone https://github.com/wandering-pork/gemini-images-mcp.git
cd gemini-images-mcp
npm install        # also builds dist/
```

### Add it to Claude Code

```bash
claude mcp add -s user gemini-images -- node /absolute/path/to/gemini-images-mcp/dist/index.js
```

`-s user` makes it available in every project. Use `-s project` to limit it to one repo.

### Or add it to another MCP client

```json
{
  "mcpServers": {
    "gemini-images": {
      "command": "node",
      "args": ["/absolute/path/to/gemini-images-mcp/dist/index.js"]
    }
  }
}
```

### First run: sign in once

The first time a tool is called, the server starts Chrome with its own profile (in `~/.gemini-images-mcp/chrome-profile`) and the debugging port turned on. **Sign in to your Google account in that window** and open gemini.google.com once. The profile remembers the login, so you only do this once.

You can also run a test generation before involving Claude:

```bash
npm run try -- "a pixel art treasure chest, plain white background" ./out 1:1
```

> **Why a separate profile?** Since Chrome 136, Chrome refuses to open a debugging port on your everyday profile. A separate profile also keeps the automation away from your normal browsing.

## Tools

### `generate_image`

| Parameter | Required | Description |
|---|---|---|
| `prompt` | yes | The full image prompt. Calls in one session share a chat, but include everything the image needs. |
| `output_dir` | yes | Absolute folder to save into. Created if it doesn't exist. |
| `filename` | no | Base name without extension. Defaults to a slug of the prompt. Never overwrites: it adds `-2`, `-3`, … |
| `aspect_ratio` | no | `1:1`, `9:16`, `3:4`, `4:3` or `16:9`. If left out, Gemini chooses (usually 1:1). |
| `new_chat` | no | `true` starts a new chat, which later calls then continue. Use it for unrelated work. |

A call takes about 15–180 seconds; the server waits up to 5 minutes for a reply. When Gemini answers that it is overloaded or hit an error, the server sends the prompt again, 3 tries at most, so a call can take up to 10 minutes. It returns the saved file paths, a link to the Gemini chat, and your current usage. If Gemini replies with text instead of an image (a refusal, or a limit message), the call returns that text as an error.

### `image_usage`

Reads gemini.google.com/usage and returns the % used and reset time for the current window and the week. It also summarises this server's own log (images today, last 7 days, recent runs).

### Example prompts to Claude

> Generate a 16:9 hero image for the landing page, a misty mountain lake at sunrise, and save it in this project's public/images folder as hero.

> Make three 1:1 app icons in a flat pastel style: a camera, a map pin and a bell. Save them to assets/icons.

> How much of my Gemini image allowance is left?

## Configuration

Set these as environment variables in your MCP config (`"env": { … }`) or with `claude mcp add -e NAME=value`.

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_CDP_URL` | `http://127.0.0.1:9222` | Where to reach Chrome's debugging port. |
| `GEMINI_CHROME_PATH` | auto-detected | Path to the Chrome executable, if it isn't found automatically. |
| `GEMINI_CHROME_PROFILE` | `~/.gemini-images-mcp/chrome-profile` | Profile folder used when the server starts Chrome itself. |
| `GEMINI_CHROME_LAUNCHER` | none | Your own shortcut or script that starts Chrome with a debugging port. Used instead of the built-in launch. |
| `GEMINI_CHAT_URL` | none | Continue this Gemini chat instead of starting a new one. |
| `GEMINI_CHAT_MAX_PROMPTS` | `8` | Prompts per chat before a new one starts. |
| `GEMINI_CHAT_MAX_FAILURES` | `2` | Failures in a row before a new chat starts. |
| `GEMINI_IMAGES_DATA` | `<repo>/data` | Folder for the usage log (`usage.jsonl`). |
| `GEMINI_DEBUG_DIR` | none | If set, saves screenshots here when the aspect-ratio control can't be found. |

If Chrome is already running with `--remote-debugging-port=9222` (started by you or by another tool), the server simply connects to it.

## Troubleshooting

| Problem | Fix |
|---|---|
| *Nothing answered at http://127.0.0.1:9222* | Another Chrome is probably holding the port, or Chrome was started without the debugging switch. Close it and retry, or point `GEMINI_CDP_URL` at the right port. |
| *Isn't signed in to Google* | Sign in to Gemini in the Chrome window the server opened, then retry. |
| *Gemini's prompt box didn't appear* | Google probably changed the page. See [When Gemini changes its page](#when-gemini-changes-its-page). |
| *Couldn't set the aspect ratio control* | The image is still made, with the ratio requested in the prompt text instead. Set `GEMINI_DEBUG_DIR` to capture a screenshot. |
| *Gemini didn't finish replying within 300s* | That chat is stuck. Try again: the next call starts a new one. |
| *The prompt stayed in Gemini's prompt box* | Google probably changed the page. See [When Gemini changes its page](#when-gemini-changes-its-page). |
| Gemini replies with text, not an image | Usually a content refusal or a usage limit. Run `image_usage` to check. |
| Chrome window in the background | Leave it open but not minimised. Gemini may hold back some controls in a hidden tab. |

## When Gemini changes its page

The automation relies on a handful of labels and elements, all in `src/gemini.ts`:

- the textbox named **"Enter a prompt for Gemini"** (the prompt bar stays collapsed until it is clicked)
- `button[aria-label="Aspect ratio"]` → `[role=menuitemradio][aria-label="16:9"]`
- the prompt box, which is empty once the prompt is sent, and the **"Send message"** button if Enter does nothing
- a button whose label starts with **"Stop"** while Gemini is still replying
- the last `model-response` → `generated-image` → a **"Download"** button, or **"More options"** → **"Download"**
- the text **"% used"** on gemini.google.com/usage

These labels are English. If your Google account uses another language, the selectors may need adjusting. Pull requests that make them more robust are welcome.

## Development

```bash
npm run build                                        # compile src/ → dist/
npm run try -- "<prompt>" <output_dir> [aspect_ratio]  # one generation, no MCP client needed
```

Source layout:

- `src/index.ts`: MCP server and tool definitions
- `src/gemini.ts`: Chrome launch/connection and the Gemini page automation
- `src/usage.ts`: local usage log and summary
- `src/try.ts`: command-line test runner

## Roadmap

- Reference images: upload local files for consistent characters and sprites
- The *Format* option next to *Aspect ratio*
- A warning or stop when weekly usage passes a threshold

## License

[MIT](LICENSE)
