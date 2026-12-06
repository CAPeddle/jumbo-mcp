/**
 * Optional catalogue resolution for store-receipt lines.
 *
 * A store receipt's line names come from the till's print layout: a fixed
 * 20-character column, abbreviated by the till ("RKWR" = rookworst), with no
 * SKU or EAN. This module turns such a line into a keyword query, then ranks
 * catalogue search hits by token overlap plus agreement between the receipt's
 * unit price and the catalogue's price or promo price.
 *
 * Everything here is pure and synchronous; the network hop lives in
 * `JumboClient.resolveReceiptItems`. A match is a labelled guess next to the
 * till text, never a replacement for it.
 */
import type { ProductSearchItem, ReceiptItem } from "./types.js";

/**
 * Common till abbreviations -> full Dutch word. Best effort and deliberately
 * small: an unknown abbreviation is left as-is and usually lowers the match to
 * `name_only` or `none`, which is the honest outcome.
 */
export const TILL_ABBREVIATIONS: Readonly<Record<string, string>> = {
  rkwr: "rookworst",
  gelder: "gelderse",
  gs: "goudse",
  hv: "halfvolle",
  hvl: "halfvolle",
  vl: "volle",
  mlk: "melk",
  yoghrt: "yoghurt",
  yogh: "yoghurt",
  kpsalade: "kipsalade",
  kpfilet: "kipfilet",
  brd: "brood",
  vlk: "volkoren",
  volk: "volkoren",
  tarw: "tarwe",
  aardap: "aardappelen",
  aardapp: "aardappelen",
  champ: "champignons",
  sinas: "sinaasappelen",
  pinda: "pindakaas",
  frisdr: "frisdrank",
  zuivelsp: "zuivelspread",
  wsmiddel: "wasmiddel",
  toiletp: "toiletpapier",
};

/** Tokens that never help a keyword search (brand handled separately). */
const STOP_TOKENS = new Set(["p", "x", "st", "stk", "stuk", "stuks"]);

/** Own-label brand word: dropped from the query, kept as a ranking hint. */
const OWN_BRAND = "jumbo";

export interface NormalizedTillName {
  /** Keyword query sent to catalogue search. Empty when nothing usable is left. */
  query: string;
  /** Word tokens (expanded, lowercase) used for overlap scoring. */
  tokens: string[];
  /** Numeric tokens such as "285", used as a pack-size hint. */
  numbers: string[];
  /** True when the till text starts with the own-label brand. */
  own_brand: boolean;
}

/** Lowercase, drop the promo marker, expand known till abbreviations. */
export function normalizeTillName(name: string): NormalizedTillName {
  const raw = (name || "")
    .replace(/\s+p\s*$/i, "")
    .toLowerCase()
    .replace(/[&/+]/g, " ")
    .replace(/[^a-z0-9à-ÿ\s'.-]/gi, " ");
  const parts = raw.split(/\s+/).map((t) => t.replace(/^[.'-]+|[.'-]+$/g, "")).filter(Boolean);

  let ownBrand = false;
  const tokens: string[] = [];
  const numbers: string[] = [];
  parts.forEach((t, i) => {
    if (/^\d+([.,]\d+)?$/.test(t)) {
      numbers.push(t.replace(",", "."));
      return;
    }
    if (t === OWN_BRAND) {
      if (i === 0) ownBrand = true;
      return;
    }
    if (STOP_TOKENS.has(t)) return;
    tokens.push(TILL_ABBREVIATIONS[t] ?? t);
  });

  return { query: tokens.join(" "), tokens, numbers, own_brand: ownBrand };
}

/**
 * True for lines that are not a product: discounts, promo headers, deposits,
 * zero or negative amounts, and stray multiplier sublines.
 */
export function isNonProductLine(item: Pick<ReceiptItem, "name" | "price">): boolean {
  const name = (item.name || "").trim().toUpperCase();
  if (!name) return true;
  if (!(item.price > 0)) return true;
  if (name.includes("STATIEGELD") || name.includes("DEPOSIT") || name.includes("EMBALLAGE")) return true;
  if (/^(ACTIE|KORTING|BONUS|VOORDEEL|ZEGEL)\b/.test(name)) return true;
  if (/^\d+\s*X\b/.test(name)) return true;
  return false;
}

/** Pack size from a catalogue title, e.g. "Brand Product 285 g" -> "285 g". */
export function parsePackSize(title: string): string | null {
  const t = title || "";
  const multi = t.match(/(\d+)\s*[xX×]\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gram|l|liter|ml|cl)\b/i);
  if (multi) return `${multi[1]} x ${multi[2].replace(",", ".")} ${unitOf(multi[3])}`;
  const m = t.match(/(\d+(?:[.,]\d+)?)\s*(kg|g|gram|gr|l|liter|ml|cl|stuks|stuk|st)\b/i);
  if (!m) return null;
  return `${m[1].replace(",", ".")} ${unitOf(m[2])}`;
}

function unitOf(u: string): string {
  const l = u.toLowerCase();
  if (l === "gram" || l === "gr") return "g";
  if (l === "liter") return "l";
  if (l === "stuk" || l === "st") return "stuks";
  return l;
}

/** Fraction of query tokens found in the title (prefix match either way, ≥3 chars). */
export function tokenOverlap(tokens: string[], title: string): number {
  if (!tokens.length) return 0;
  const words = (title || "").toLowerCase().split(/[^a-z0-9à-ÿ]+/i).filter(Boolean);
  let hit = 0;
  for (const tok of tokens) {
    const found = words.some(
      (w) => w === tok || (Math.min(w.length, tok.length) >= 3 && (w.startsWith(tok) || tok.startsWith(w)))
    );
    if (found) hit++;
  }
  return hit / tokens.length;
}

export type MatchConfidence = "exact_price" | "name_only" | "none";

export interface RankedCandidate {
  sku: string;
  title: string;
  url: string;
  price: number;
  promo_price: number | null;
  overlap: number;
  price_agrees: boolean;
  score: number;
}

/** Minimum share of query tokens that must appear in a candidate's title. */
export const MIN_OVERLAP = 0.5;

/**
 * Whether a receipt unit price can be compared with a pack price. Weighed
 * lines (fractional quantity, priced per kg) cannot.
 */
export function isPriceComparable(item: Pick<ReceiptItem, "quantity">): boolean {
  return Number.isInteger(item.quantity);
}

/** Score catalogue products against one receipt line; best first. */
export function rankCandidates(
  item: Pick<ReceiptItem, "unit_price" | "quantity">,
  norm: NormalizedTillName,
  products: ProductSearchItem[]
): RankedCandidate[] {
  // Receipt prices are euros (float); catalogue prices are integer cents.
  const receiptCents = Math.round((item.unit_price ?? 0) * 100);
  const comparable = isPriceComparable(item) && receiptCents > 0;

  return products
    .map((p) => {
      const overlap = tokenOverlap(norm.tokens, p.title);
      const priceAgrees =
        comparable && (p.price === receiptCents || (p.promo_price !== null && p.promo_price === receiptCents));
      const title = (p.title || "").toLowerCase();
      const brandBonus = norm.own_brand && title.startsWith(OWN_BRAND) ? 0.1 : 0;
      const numberBonus = norm.numbers.some((n) => new RegExp(`\\b${n.replace(".", "[.,]")}\\b`).test(title))
        ? 0.1
        : 0;
      const score = overlap + (priceAgrees ? 1 : 0) + brandBonus + numberBonus;
      return {
        sku: p.sku,
        title: p.title,
        url: p.url,
        price: p.price,
        promo_price: p.promo_price,
        overlap,
        price_agrees: priceAgrees,
        score,
      };
    })
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
}

export type ReceiptLineMatchStatus =
  | "resolved"
  | "unresolved"
  | "not_product"
  | "over_cap"
  | "search_failed";

export interface ReceiptLineMatch {
  status: ReceiptLineMatchStatus;
  confidence: MatchConfidence;
  /** The keyword query sent to catalogue search, if one was sent. */
  query: string | null;
  sku: string | null;
  title: string | null;
  url: string | null;
  pack_size: string | null;
  /** Today's catalogue price in cents (not the price on the purchase date). */
  catalogue_price: number | null;
  catalogue_promo_price: number | null;
  candidates: Array<Pick<RankedCandidate, "sku" | "title" | "price" | "promo_price" | "overlap" | "price_agrees">>;
  /** Why the line was not resolved, when it was not. */
  reason?: string;
}

export function emptyMatch(
  status: ReceiptLineMatchStatus,
  query: string | null,
  reason?: string
): ReceiptLineMatch {
  return {
    status,
    confidence: "none",
    query,
    sku: null,
    title: null,
    url: null,
    pack_size: null,
    catalogue_price: null,
    catalogue_promo_price: null,
    candidates: [],
    ...(reason ? { reason } : {}),
  };
}

/** Pick the match (or explicit no-match) from ranked candidates. */
export function pickMatch(query: string, ranked: RankedCandidate[]): ReceiptLineMatch {
  const candidates = ranked.slice(0, 3).map((c) => ({
    sku: c.sku,
    title: c.title,
    price: c.price,
    promo_price: c.promo_price,
    overlap: Math.round(c.overlap * 100) / 100,
    price_agrees: c.price_agrees,
  }));
  const best = ranked.find((c) => c.overlap >= MIN_OVERLAP);
  if (!best) {
    return { ...emptyMatch("unresolved", query, "no catalogue title shares enough words with the till text"), candidates };
  }
  return {
    status: "resolved",
    confidence: best.price_agrees ? "exact_price" : "name_only",
    query,
    sku: best.sku,
    title: best.title,
    url: best.url,
    pack_size: parsePackSize(best.title),
    catalogue_price: best.price,
    catalogue_promo_price: best.promo_price,
    candidates,
  };
}
