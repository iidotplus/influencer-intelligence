/**
 * Photos in a chat. The photo itself is never stored: the site has it described in
 * text and keeps that description at the end of the question, so the mind sees it in
 * later turns too and the history shows that a photo was sent.
 */

const TAIL = /\n*\[Photo attached: ([\s\S]*)\]\s*$/;

/** The question as stored: its text, then the photo's description. */
export const withPhoto = (text: string, description: string) => `${text}\n\n[Photo attached: ${description}]`.trim();

/** A stored question split back into what the person typed and the photo's description, if any. */
export function splitPhoto(content: string): { text: string; photo: string | null } {
  const m = content.match(TAIL);
  return m ? { text: content.slice(0, m.index).trim(), photo: m[1].trim() } : { text: content, photo: null };
}

/** The longest side a photo is shrunk to in the browser before it's sent. */
export const PHOTO_MAX_SIDE = 1280;

/** Shrink a picked or pasted image to a JPEG data URL. Null when the browser can't read it. */
export async function shrinkPhoto(file: File): Promise<string | null> {
  if (!file.type.startsWith("image/")) return null;
  let img: ImageBitmap | HTMLImageElement;
  try {
    img = await createImageBitmap(file);
  } catch {
    const url = URL.createObjectURL(file);
    try {
      img = await new Promise<HTMLImageElement>((ok, fail) => {
        const el = new Image();
        el.onload = () => ok(el);
        el.onerror = fail;
        el.src = url;
      });
    } catch {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#fff"; // transparent PNGs get a white background, not black
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  if ("close" in img) img.close();
  return canvas.toDataURL("image/jpeg", 0.85);
}
