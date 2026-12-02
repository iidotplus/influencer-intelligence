import "server-only";

import { OpenAICompatibleLLM } from "@ii/brain-core";

/** A photo as the browser sends it: a JPEG, PNG or WebP data URL, at most ~3 MB. */
const DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const MAX_CHARS = 4_000_000;

export const isPhoto = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_CHARS && DATA_URL.test(v);

/**
 * Has a vision model describe the photo in text, for a mind that can't see images.
 * `text` is null when the photo isn't something the site answers about.
 */
export async function describePhoto(image: string, question: string) {
  const model = process.env.LLM_MODEL_VISION ?? "deepseek-flash";
  const prompt = [
    "Someone sent this image with a question for a crypto trader. Describe it for the trader, who can't see it.",
    "Start with what it is (a price chart, a screenshot of a post, a wallet, a photo). Copy any visible text, tickers, prices, numbers, dates, timeframes and chart levels exactly.",
    "Plain text, no preamble, under 120 words.",
    "If it shows nudity or sexual content, gore, or a child, reply with exactly: UNSUITABLE",
    question ? `Their question: ${question}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const r = await new OpenAICompatibleLLM().see(image, prompt, { model, temperature: 0.2, maxTokens: 300, thinking: "disabled" });
  const text = r.text.replace(/\s+\n/g, "\n").trim();
  return { text: !text || /^UNSUITABLE\b/i.test(text) ? null : text.slice(0, 900), usage: r.usage, model: r.model };
}
