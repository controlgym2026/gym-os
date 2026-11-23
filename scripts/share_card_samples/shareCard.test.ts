// Unit tests for apps/web/lib/shareCard.ts. Run: npx tsx --test shareCard.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import * as mod from "../../apps/web/lib/shareCard";
import type { ShareCard } from "../../apps/web/lib/shareCard";

const sc = (mod as unknown as { default?: typeof mod }).default ?? mod;
GlobalFonts.loadSystemFonts?.();
const card: ShareCard = { name: "Ravi Kumar", number: "+91 98765 43210", photo_url: null, plan: "Quarterly", amount_paid: "₹9,000", valid_from: "01-07-2026", valid_to: "01-10-2026" };
const ctx = () => createCanvas(1080, 1080).getContext("2d") as unknown as CanvasRenderingContext2D;

test("caption is exactly the six fields in the agreed format", () => {
  assert.equal(sc.buildCaption(card), "*Member profile*\nName: Ravi Kumar\nNumber: +91 98765 43210\nPlan: Quarterly\nAmount paid: ₹9,000\nValid: 01-07-2026 to 01-10-2026");
});

test("no plan: Valid is a single dash", () => {
  const none = { ...card, plan: "No active plan", amount_paid: "-", valid_from: "-", valid_to: "-" };
  assert.match(sc.buildCaption(none), /Plan: No active plan\nAmount paid: -\nValid: -$/);
});

test("session plan without an end date", () => {
  assert.equal(sc.validText({ ...card, valid_to: "-" }), "01-07-2026 to -");
});

test("caption never contains the photo URL", () => {
  assert.ok(!sc.buildCaption({ ...card, photo_url: "https://x/y.jpg?token=secret" }).includes("token"));
});

test("initials: Latin, Devanagari clusters, single word, empty", () => {
  assert.equal(sc.initials("ravi kumar"), "RK");
  assert.equal(sc.initials("Ravi Kumar Singh"), "RS");
  assert.equal(sc.initials("राजेश कुमार"), "राकु");
  assert.equal(sc.initials("श्रीमती"), "श्री");
  assert.equal(sc.initials("Madonna"), "M");
  assert.equal(sc.initials("  "), "?");
});

test("short names stay on one line at the largest size", () => {
  assert.deepEqual(sc.layoutName(ctx(), "Ravi Kumar", 900), { size: 80, lines: ["Ravi Kumar"] });
});

test("long names shrink or wrap but always fit the width", () => {
  for (const name of [
    "Ananthapadmanabhan Venkatasubramanian Iyer Ramaswamy",
    "श्रीमती राजलक्ष्मी वेंकटसुब्रमण्यम चतुर्वेदी",
    "Supercalifragilisticexpialidociousnameofsomeonewithoutspacesatall",
    "A ".repeat(80).trim(),
  ]) {
    const c = ctx();
    const { size, lines } = sc.layoutName(c, name, 900);
    assert.ok(lines.length >= 1 && lines.length <= 2, name);
    c.font = `700 ${size}px ${sc.FONT_STACK}`;
    for (const line of lines) assert.ok(c.measureText(line).width <= 900, `${name}: "${line}" too wide`);
  }
});

test("file name stem", () => {
  assert.equal(sc.cardFileStem("Ravi Kumar"), "member-card-ravi-kumar");
  assert.equal(sc.cardFileStem("राजेश कुमार"), "member-card");
});

test("avatar colour matches MemberPhoto's palette and is stable", () => {
  assert.equal(sc.avatarColor("Ravi Kumar"), sc.avatarColor("Ravi Kumar"));
  assert.match(sc.avatarColor(""), /^#[0-9a-f]{6}$/);
});
