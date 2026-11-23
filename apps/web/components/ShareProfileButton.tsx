import { useEffect, useRef, useState } from "react";
import { apiFetch, apiFetchBlob } from "@/lib/api";
import { CARD_SIZE, MAX_CARD_BYTES, buildCaption, cardFileStem, drawCard, type ShareCard } from "@/lib/shareCard";

type Prepared = { file: File; png: Blob; caption: string };
type Photo = CanvasImageSource & { width: number; height: number; close?: () => void };

function ShareIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" />
    </svg>
  );
}

/** apiFetch errors read "GET /path -> 429 {"detail":"..."}"; show the
 * API's own detail when there is one. */
function errorText(err: unknown): string {
  if (!(err instanceof Error)) return "Could not prepare the card. Please try again.";
  const match = err.message.match(/"detail":\s*"([^"]+)"/);
  return match ? match[1] : "Could not prepare the card. Please try again.";
}

async function blobToPhoto(blob: Blob): Promise<Photo> {
  if (typeof createImageBitmap === "function") return createImageBitmap(blob);
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The photo as a blob, so drawing it can't taint the canvas: first the
 * signed Storage URL (needs CORS from Storage), then our own API's
 * same-data proxy. null -> initials avatar. */
async function loadPhoto(card: ShareCard, memberId: string, token: string): Promise<Photo | null> {
  if (card.photo_url) {
    try {
      const res = await fetch(card.photo_url, { mode: "cors", credentials: "omit" });
      if (res.ok) return await blobToPhoto(await res.blob());
    } catch {
      /* CORS or network — fall through to the API */
    }
    try {
      return await blobToPhoto(await apiFetchBlob(`/members/${memberId}/share-card/photo`, { token }));
    } catch {
      /* no usable photo */
    }
  }
  return null;
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not encode the card"))), type, quality),
  );
}

/** PNG when it's small enough (initials cards are); a photo card becomes a
 * JPEG, stepping quality down until it's under ~300 KB. */
async function encodeCard(canvas: HTMLCanvasElement): Promise<Blob> {
  const png = await canvasBlob(canvas, "image/png");
  if (png.size <= MAX_CARD_BYTES) return png;
  let jpeg = png;
  for (const q of [0.88, 0.8, 0.72, 0.64, 0.56]) {
    jpeg = await canvasBlob(canvas, "image/jpeg", q);
    if (jpeg.size <= MAX_CARD_BYTES) break;
  }
  return jpeg;
}

function canShareFiles(file: File): boolean {
  return typeof navigator !== "undefined" && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
}

/** "Share profile": sends the member's six-field card to any WhatsApp
 * contact via the phone's share sheet (or, on desktop, download / copy /
 * WhatsApp text). Not the row's WhatsApp icon, which chats with the member. */
export default function ShareProfileButton({ memberId, token }: { memberId: string; token: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setPrepared(null);
    setMenuOpen(false);
  }, [memberId]);

  useEffect(() => {
    if (!menuOpen) return;
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  async function prepare(): Promise<Prepared> {
    const card = await apiFetch<ShareCard>(`/members/${memberId}/share-card`, { token });
    const photo = await loadPhoto(card, memberId, token);
    const canvas = document.createElement("canvas");
    canvas.width = CARD_SIZE;
    canvas.height = CARD_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas not supported");
    drawCard(ctx, card, photo);
    photo?.close?.();
    const blob = await encodeCard(canvas);
    const png = blob.type === "image/png" ? blob : await canvasBlob(canvas, "image/png");
    const ext = blob.type === "image/png" ? "png" : "jpg";
    const file = new File([blob], `${cardFileStem(card.name)}.${ext}`, { type: blob.type });
    return { file, png, caption: buildCaption(card) };
  }

  /** Returns false when the share sheet couldn't open (e.g. the tap's user
   * activation expired while the card was being prepared). */
  async function share(p: Prepared): Promise<boolean> {
    try {
      await navigator.share({ files: [p.file], text: p.caption });
      return true;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return true; // staff closed the sheet
      return false;
    }
  }

  async function handleClick() {
    setError(null);
    setStatus(null);
    if (prepared) {
      setMenuOpen((v) => !v);
      return;
    }
    setBusy(true);
    try {
      const p = await prepare();
      setPrepared(p);
      if (canShareFiles(p.file) && (await share(p))) return;
      setMenuOpen(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function download(p: Prepared) {
    const url = URL.createObjectURL(p.file);
    const a = document.createElement("a");
    a.href = url;
    a.download = p.file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setMenuOpen(false);
  }

  async function copyImage(p: Prepared) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": p.png })]);
      setStatus("Card copied. Paste it into a WhatsApp Web chat.");
    } catch {
      setError("This browser couldn't copy the image. Use Download card instead.");
    }
    setMenuOpen(false);
  }

  function openWhatsApp(p: Prepared) {
    window.open(`https://wa.me/?text=${encodeURIComponent(p.caption)}`, "_blank", "noopener,noreferrer");
    setMenuOpen(false);
  }

  const canCopy = typeof navigator !== "undefined" && !!navigator.clipboard?.write && typeof ClipboardItem !== "undefined";
  const item = "w-full text-left px-3 py-2 text-sm hover:bg-gray-100";

  return (
    <div ref={ref} className="relative">
      <button
        onClick={handleClick}
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="Share this member's profile card with any WhatsApp contact"
        className="inline-flex items-center gap-2 rounded border px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50"
      >
        <ShareIcon />
        {busy ? "Preparing card…" : "Share profile"}
      </button>
      <p className="mt-1 text-xs text-gray-500">This sends the member&apos;s name, number and photo outside Gym OS.</p>

      {menuOpen && prepared && (
        <div role="menu" className="absolute left-0 z-20 mt-1 w-64 rounded border border-gray-200 bg-white shadow-lg py-1">
          {canShareFiles(prepared.file) && (
            <button role="menuitem" className={item} onClick={() => share(prepared).then(() => setMenuOpen(false))}>
              Share…
            </button>
          )}
          <button role="menuitem" className={item} onClick={() => download(prepared)}>
            Download card
          </button>
          {canCopy && (
            <button role="menuitem" className={item} onClick={() => copyImage(prepared)}>
              Copy image
            </button>
          )}
          <button role="menuitem" className={item} onClick={() => openWhatsApp(prepared)}>
            Open WhatsApp with text
          </button>
        </div>
      )}

      {status && <p className="mt-1 text-xs text-emerald-700">{status}</p>}
      {error && (
        <p role="alert" className="mt-1 text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
