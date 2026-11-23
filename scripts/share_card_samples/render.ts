// Renders sample cards with the real drawing code from apps/web/lib/shareCard.ts
// and the same size rule as ShareProfileButton (PNG if <= 300 KB, else JPEG
// stepping quality down). Usage: npx tsx render.ts [outDir]
import { createCanvas, loadImage, GlobalFonts } from "@napi-rs/canvas";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as shareCardModule from "../../apps/web/lib/shareCard";
import type { ShareCard } from "../../apps/web/lib/shareCard";
// apps/web has no "type": "module", so tsx loads it as CommonJS
const sc = ((shareCardModule as unknown as { default?: typeof shareCardModule }).default ?? shareCardModule);
const { CARD_SIZE, MAX_CARD_BYTES, buildCaption, drawCard } = sc;

const outDir = process.argv[2] ?? "out";
mkdirSync(outDir, { recursive: true });
GlobalFonts.loadSystemFonts?.();

/** A synthetic "photo" (no real member data): gradient + noise + head shape,
 * so the JPEG size is closer to a real camera photo than a flat image is. */
function syntheticPhoto() {
  const w = 900, h = 1200;
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "#5b7c99"); g.addColorStop(1, "#c9b79c");
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#e0b48c"; ctx.beginPath(); ctx.ellipse(w / 2, 470, 190, 240, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = "#2f3b4c"; ctx.beginPath(); ctx.ellipse(w / 2, 1180, 380, 420, 0, 0, Math.PI * 2); ctx.fill();
  const img = ctx.getImageData(0, 0, w, h);
  let seed = 7;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const n = (seed % 41) - 20;
    img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
  }
  ctx.putImageData(img, 0, 0);
  return loadImage(c.toBuffer("image/png"));
}

function encode(canvas: ReturnType<typeof createCanvas>): { buf: Buffer; ext: string } {
  const png = canvas.toBuffer("image/png");
  if (png.length <= MAX_CARD_BYTES) return { buf: png, ext: "png" };
  let jpeg = png;
  for (const q of [88, 80, 72, 64, 56]) {
    jpeg = canvas.toBuffer("image/jpeg", q);
    if (jpeg.length <= MAX_CARD_BYTES) break;
  }
  return { buf: jpeg, ext: "jpg" };
}

const base: ShareCard = { name: "", number: "+91 98765 43210", photo_url: null, plan: "Quarterly", amount_paid: "₹9,000", valid_from: "01-07-2026", valid_to: "01-10-2026" };
const samples: [string, ShareCard, boolean][] = [
  ["with-photo", { ...base, name: "Ravi Kumar" }, true],
  ["no-photo", { ...base, name: "Priya Sharma", plan: "Monthly", amount_paid: "₹1,500", valid_from: "15-11-2026", valid_to: "15-12-2026" }, false],
  ["long-hindi-name", { ...base, name: "श्रीमती राजलक्ष्मी वेंकटसुब्रमण्यम चतुर्वेदी", plan: "वार्षिक सदस्यता", amount_paid: "₹1,25,000", valid_from: "01-04-2026", valid_to: "31-03-2027" }, false],
  ["long-hindi-name-with-photo", { ...base, name: "राजेश कुमार शर्मा", number: "+91 91234 56789" }, true],
  ["long-latin-name", { ...base, name: "Ananthapadmanabhan Venkatasubramanian Iyer Ramaswamy" }, false],
  ["no-plan", { ...base, name: "Aman Gill", number: "-", plan: "No active plan", amount_paid: "-", valid_from: "-", valid_to: "-" }, false],
];

const photo = await syntheticPhoto();
for (const [stem, card, withPhoto] of samples) {
  const canvas = createCanvas(CARD_SIZE, CARD_SIZE);
  drawCard(canvas.getContext("2d") as unknown as CanvasRenderingContext2D, card, withPhoto ? (photo as unknown as CanvasImageSource & { width: number; height: number }) : null);
  const { buf, ext } = encode(canvas);
  const file = join(outDir, `${stem}.${ext}`);
  writeFileSync(file, buf);
  console.log(`${file}  ${(buf.length / 1024).toFixed(0)} KB  ${buf.length <= MAX_CARD_BYTES ? "ok" : "OVER 300 KB"}`);
}
console.log("\nCaption example:\n" + buildCaption(samples[0][1]));
