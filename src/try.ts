// Manual check without Claude: node dist/try.js "<prompt>" <output_dir> [aspect_ratio]
import { generateImage, type AspectRatio } from "./gemini.js";
import { usageSummary } from "./usage.js";

const [prompt, outputDir, aspect] = process.argv.slice(2);
if (!prompt || !outputDir) {
  console.error('Usage: node dist/try.js "<prompt>" <output_dir> [aspect_ratio]');
  process.exit(1);
}
const r = await generateImage({ prompt, outputDir, aspectRatio: aspect as AspectRatio | undefined });
console.log(JSON.stringify(r, null, 2));
console.log("\n" + usageSummary());
