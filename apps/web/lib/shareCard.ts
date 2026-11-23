/** Share profile card: caption text and the 1080x1080 card image, drawn
 * entirely in the browser from GET /members/{id}/share-card. No third-party
 * service renders or hosts anything.
 *
 * The drawing code only uses the standard 2D canvas API, so
 * scripts/share_card_samples renders the same function in Node to produce
 * the sample PNGs. */

/** Exactly what the API returns: the six allow-listed fields, already
 * formatted for display ("-" when there's nothing to show). */
export type ShareCard = {
  name: string;
  number: string;
  photo_url: string | null;
  plan: string;
  amount_paid: string;
  valid_from: string;
  valid_to: string;
};

export const CARD_SIZE = 1080;
export const MAX_CARD_BYTES = 300_000;

/** System fonts only. The Devanagari faces (Noto Sans Devanagari on Android,
 * Kohinoor/Devanagari Sangam on iOS, Nirmala UI or Mangal on Windows) are
 * named so a Hindi name never falls back to empty boxes. */
export const FONT_STACK =
  'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", "Noto Sans Devanagari", "Kohinoor Devanagari", "Devanagari Sangam MN", "Nirmala UI", Mangal, sans-serif';

const INK = "#111827";
const MUTED = "#6b7280";
const RULE = "#e5e7eb";

// Same palette and hash as MemberPhoto's initial avatar, so the card's
// avatar matches what staff see in the app.
const AVATAR_COLORS = ["#059669", "#0d9488", "#2563eb", "#9333ea", "#e11d48", "#d97706"];

export function avatarColor(name: string): string {
  const key = name || "?";
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function graphemes(text: string): string[] {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(t: string): Iterable<{ segment: string }> } }).Segmenter;
  if (Seg) return Array.from(new Seg(undefined, { granularity: "grapheme" }).segment(text), (s) => s.segment);
  return Array.from(text);
}

/** "Ravi Kumar" -> "RK", "राजेश कुमार" -> "राकु" (whole grapheme clusters, so
 * a Devanagari initial keeps its vowel sign), one word -> one initial. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => w && w !== "-");
  if (words.length === 0) return "?";
  const first = graphemes(words[0])[0] ?? "";
  const last = words.length > 1 ? (graphemes(words[words.length - 1])[0] ?? "") : "";
  return (first + last).toUpperCase();
}

export function validText(card: ShareCard): string {
  if (card.valid_from === "-" && card.valid_to === "-") return "-";
  return `${card.valid_from} to ${card.valid_to}`;
}

export function buildCaption(card: ShareCard): string {
  return [
    "*Member profile*",
    `Name: ${card.name}`,
    `Number: ${card.number}`,
    `Plan: ${card.plan}`,
    `Amount paid: ${card.amount_paid}`,
    `Valid: ${validText(card)}`,
  ].join("\n");
}

export function cardFileStem(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug ? `member-card-${slug}` : "member-card";
}

type Ctx = CanvasRenderingContext2D;
type Photo = { width: number; height: number };

function font(weight: number, size: number) {
  return `${weight} ${size}px ${FONT_STACK}`;
}

function ellipsize(ctx: Ctx, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const parts = graphemes(text);
  while (parts.length > 1 && ctx.measureText(parts.join("") + "…").width > maxWidth) parts.pop();
  return parts.join("").trimEnd() + "…";
}

function wrapTwoLines(ctx: Ctx, text: string, maxWidth: number): string[] | null {
  const words = text.split(/\s+/);
  if (words.length < 2) return null;
  // the split that best balances the two lines and fits both
  let best: string[] | null = null;
  let bestWidth = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const w = Math.max(ctx.measureText(a).width, ctx.measureText(b).width);
    if (w <= maxWidth && w < bestWidth) {
      best = [a, b];
      bestWidth = w;
    }
  }
  return best;
}

/** One line as large as fits (80 -> 52px); otherwise two lines (60 -> 44px);
 * a name too long even for that keeps two lines and ends in "…". */
export function layoutName(ctx: Ctx, name: string, maxWidth: number): { size: number; lines: string[] } {
  for (let size = 80; size >= 52; size -= 4) {
    ctx.font = font(700, size);
    if (ctx.measureText(name).width <= maxWidth) return { size, lines: [name] };
  }
  for (let size = 60; size >= 44; size -= 4) {
    ctx.font = font(700, size);
    const lines = wrapTwoLines(ctx, name, maxWidth);
    if (lines) return { size, lines };
  }
  ctx.font = font(700, 44);
  const words = name.split(/\s+/);
  let first = "";
  let i = 0;
  while (i < words.length && ctx.measureText(first ? `${first} ${words[i]}` : words[i]).width <= maxWidth) {
    first = first ? `${first} ${words[i]}` : words[i];
    i++;
  }
  if (!first) return { size: 44, lines: [ellipsize(ctx, name, maxWidth)] };
  return { size: 44, lines: [first, ellipsize(ctx, words.slice(i).join(" "), maxWidth)] };
}

function roundedRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Draws the card onto a 1080x1080 context. `photo` must come from a blob
 * (createImageBitmap or an object URL) so the canvas is never tainted. */
export function drawCard(ctx: Ctx, card: ShareCard, photo: (CanvasImageSource & Photo) | null): void {
  const S = CARD_SIZE;
  const M = 90; // side margin
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, S, S);

  // Portrait photo (5:6) or initials avatar
  const pw = 360;
  const ph = 432;
  const px = (S - pw) / 2;
  const py = 64;
  ctx.save();
  roundedRect(ctx, px, py, pw, ph, 28);
  ctx.clip();
  if (photo && photo.width > 0 && photo.height > 0) {
    const scale = Math.max(pw / photo.width, ph / photo.height);
    const sw = pw / scale;
    const sh = ph / scale;
    const sx = (photo.width - sw) / 2;
    const sy = Math.max(0, (photo.height - sh) / 3); // bias up: keep faces in frame
    ctx.drawImage(photo, sx, sy, sw, sh, px, py, pw, ph);
  } else {
    ctx.fillStyle = avatarColor(card.name);
    ctx.fillRect(px, py, pw, ph);
    const text = initials(card.name);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    let size = 150;
    ctx.font = font(700, size);
    while (size > 60 && ctx.measureText(text).width > pw - 60) {
      size -= 10;
      ctx.font = font(700, size);
    }
    ctx.fillText(text, S / 2, py + ph / 2 + size * 0.36);
  }
  ctx.restore();
  ctx.strokeStyle = RULE;
  ctx.lineWidth = 2;
  roundedRect(ctx, px, py, pw, ph, 28);
  ctx.stroke();

  // Name, centred in the band between the photo and the divider
  const { size, lines } = layoutName(ctx, card.name, S - 2 * M);
  ctx.font = font(700, size);
  ctx.fillStyle = INK;
  ctx.textAlign = "center";
  const lineHeight = size * 1.25;
  const bandTop = 528;
  const bandBottom = 724;
  const blockHeight = lineHeight * lines.length;
  let baseline = bandTop + (bandBottom - bandTop - blockHeight) / 2 + size;
  for (const line of lines) {
    ctx.fillText(line, S / 2, baseline);
    baseline += lineHeight;
  }

  ctx.fillStyle = RULE;
  ctx.fillRect(M, 744, S - 2 * M, 2);

  // Detail rows: label left, value right
  const rows: [string, string][] = [
    ["Number", card.number],
    ["Plan", card.plan],
    ["Amount paid", card.amount_paid],
    ["Valid", validText(card)],
  ];
  const labelWidth = 290;
  rows.forEach(([label, value], i) => {
    const y = 816 + i * 72;
    ctx.textAlign = "left";
    ctx.font = font(400, 34);
    ctx.fillStyle = MUTED;
    ctx.fillText(label, M, y);

    const maxWidth = S - 2 * M - labelWidth;
    let vs = 40;
    ctx.font = font(600, vs);
    while (vs > 28 && ctx.measureText(value).width > maxWidth) {
      vs -= 2;
      ctx.font = font(600, vs);
    }
    ctx.textAlign = "right";
    ctx.fillStyle = INK;
    ctx.fillText(ellipsize(ctx, value, maxWidth), S - M, y);
  });
}
