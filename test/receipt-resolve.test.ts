/**
 * Receipt-line catalogue resolution tests (issue #1). Mocked HTTP only, and
 * every product, price and receipt line here is invented.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.JUMBO_TOKEN = "***";
process.env.JUMBO_TOKENS_FILE = "/nonexistent/jumbo-mcp/tokens.json";
delete process.env.JUMBO_REFRESH_TOKEN;

const { JumboClient } = await import("../src/client.js");
const {
  normalizeTillName,
  isNonProductLine,
  parsePackSize,
  tokenOverlap,
  rankCandidates,
  pickMatch,
} = await import("../src/receipt-resolve.js");

type Call = { op: string | undefined; body: any };
let calls: Call[] = [];
const op = (body: any) => (/(?:query|mutation)\s+(\w+)/.exec(body?.query || "") || [])[1];

function installFetch(handler: (body: any) => any): void {
  calls = [];
  (globalThis as any).fetch = async (_url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ op: op(body), body });
    return handler(body);
  };
}
function json(data: any, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data;
    },
    async text() {
      return JSON.stringify(data);
    },
  };
}
function receiptDoc(lines: string[]): string {
  return JSON.stringify({
    documents: [
      {
        documents: [
          {
            printSections: [
              { textObjects: [{ textLines: lines.map((t) => ({ texts: [{ text: t }] })) }] },
            ],
          },
        ],
      },
    ],
  });
}
const product = (sku: string, title: string, price: number, promoPrice: number | null = null) => ({
  sku,
  title,
  link: `/producten/${sku.toLowerCase()}`,
  price: { price, promoPrice, pricePerUnit: { price } },
  availability: { isAvailable: true },
  promotions: [],
});
const searchItem = (sku: string, title: string, price: number, promo: number | null = null) => ({
  sku,
  title,
  url: `https://www.jumbo.com/producten/${sku}`,
  price,
  price_formatted: "",
  promo_price: promo,
  promo_price_formatted: null,
  unit_price: null,
  unit_price_formatted: null,
  is_available: true,
  promotions: [],
});

// ---------------------------------------------------------------- pure parts

test("normalizeTillName expands till abbreviations and splits numbers off", () => {
  const n = normalizeTillName("ACME RKWR GELDER 250");
  assert.equal(n.query, "acme rookworst gelderse");
  assert.deepEqual(n.numbers, ["250"]);
  assert.equal(n.own_brand, false);
});

test("normalizeTillName drops the own-label brand from the query but keeps it as a hint", () => {
  const n = normalizeTillName("JUMBO GS KAAS P");
  assert.equal(n.query, "goudse kaas");
  assert.equal(n.own_brand, true);
});

test("normalizeTillName leaves unknown abbreviations alone", () => {
  assert.equal(normalizeTillName("ZZQ WIDGET").query, "zzq widget");
});

test("isNonProductLine skips discounts, deposits, zero/negative amounts", () => {
  assert.equal(isNonProductLine({ name: "ACTIE 2E HALVE PRIJS", price: 1.0 }), true);
  assert.equal(isNonProductLine({ name: "KORTING", price: 0.5 }), true);
  assert.equal(isNonProductLine({ name: "STATIEGELD", price: 0.25 }), true);
  assert.equal(isNonProductLine({ name: "TEST KOEKJES", price: -0.5 }), true);
  assert.equal(isNonProductLine({ name: "TEST KOEKJES", price: 0 }), true);
  assert.equal(isNonProductLine({ name: "2 X 1,00", price: 2.0 }), true);
  assert.equal(isNonProductLine({ name: "TEST KOEKJES", price: 1.29 }), false);
});

test("parsePackSize reads common pack sizes from catalogue titles", () => {
  assert.equal(parsePackSize("Acme Rookworst Gelderse 250 g"), "250 g");
  assert.equal(parsePackSize("Acme Halfvolle Melk 1,5 L"), "1.5 l");
  assert.equal(parsePackSize("Acme Frisdrank 6 x 330 ml"), "6 x 330 ml");
  assert.equal(parsePackSize("Acme Eieren 10 stuks"), "10 stuks");
  assert.equal(parsePackSize("Acme Bananen"), null);
});

test("tokenOverlap matches truncated words by prefix", () => {
  assert.equal(tokenOverlap(["broodj"], "Acme Broodjes Wit"), 1);
  assert.equal(tokenOverlap(["koek", "zzq"], "Acme Koekjes"), 0.5);
  assert.equal(tokenOverlap([], "anything"), 0);
});

test("rankCandidates prefers a price match (euros vs cents) over a name-only hit", () => {
  const norm = normalizeTillName("ACME RKWR GELDER 250");
  const ranked = rankCandidates({ unit_price: 3.49, quantity: 1 }, norm, [
    searchItem("A1", "Acme Rookworst Gelderse Mager 375 g", 4.29 * 100),
    searchItem("A2", "Acme Rookworst Gelderse 250 g", 349),
  ]);
  assert.equal(ranked[0].sku, "A2");
  assert.equal(ranked[0].price_agrees, true);
  assert.equal(ranked[1].price_agrees, false);
});

test("rankCandidates accepts the promo price as agreement", () => {
  const norm = normalizeTillName("ACME KOEKJES");
  const [best] = rankCandidates({ unit_price: 1.0, quantity: 1 }, norm, [
    searchItem("K1", "Acme Koekjes 200 g", 149, 100),
  ]);
  assert.equal(best.price_agrees, true);
});

test("weighed lines never claim exact_price", () => {
  const norm = normalizeTillName("ACME GEHAKT");
  const ranked = rankCandidates({ unit_price: 9.99, quantity: 0.412 }, norm, [
    searchItem("G1", "Acme Gehakt 500 g", 999),
  ]);
  const m = pickMatch(norm.query, ranked);
  assert.equal(m.confidence, "name_only");
});

test("pickMatch returns confidence none rather than guessing", () => {
  const norm = normalizeTillName("ACME WIDGET");
  const m = pickMatch(norm.query, rankCandidates({ unit_price: 1.99, quantity: 1 }, norm, [
    searchItem("X1", "Something Else Entirely", 199),
  ]));
  assert.equal(m.status, "unresolved");
  assert.equal(m.confidence, "none");
  assert.equal(m.sku, null);
  assert.equal(m.candidates.length, 1, "candidates are still shown for inspection");
});

// ------------------------------------------------------------- client layer

const LINES = [
  "OMSCHRIJVING",
  "ACME RKWR GELDER 250 3,49",
  "ACTIE ACME KOEKJES -0,50",
  "STATIEGELD 0,25",
  "ACME KOEKJES 1,49",
  "ACME KOEKJES 1,49",
  "Totaal 6,22",
];

function handler(searchFails = false) {
  return (body: any) => {
    switch (op(body)) {
      case "GetDigitalReceipt":
        return json({
          data: {
            receipt: {
              receiptImage: { image: receiptDoc(LINES), type: "json" },
              store: { name: "Test Store" },
              purchaseEndOn: "2000-01-01T10:00:00Z",
            },
          },
        });
      case "SearchProductsByKeyword": {
        const term = body.variables?.input?.searchTerms;
        if (searchFails && term === "acme koekjes") return json({ errors: [{ message: "boom" }] });
        if (term === "acme rookworst gelderse") {
          return json({
            data: {
              searchProducts: {
                count: 2,
                products: [
                  product("A1", "Acme Rookworst Gelderse Mager 375 g", 429),
                  product("A2", "Acme Rookworst Gelderse 250 g", 349),
                ],
              },
            },
          });
        }
        if (term === "acme koekjes") {
          return json({ data: { searchProducts: { count: 1, products: [product("K1", "Acme Koekjes 200 g", 149)] } } });
        }
        return json({ data: { searchProducts: { count: 0, products: [] } } });
      }
      default:
        return json({ data: {} });
    }
  };
}
const searches = () => calls.filter((c) => c.op === "SearchProductsByKeyword");

test("default receipt details make no catalogue searches and keep till names", async () => {
  installFetch(handler());
  const d = await new JumboClient().getReceiptDetails("t-default");
  assert.equal(searches().length, 0);
  assert.equal(d.product_resolution, undefined);
  assert.equal(d.items[0].name, "ACME RKWR GELDER 250");
  assert.equal(d.items[0].name_source, "till_print");
  assert.equal(d.items[0].match, undefined);
});

test("resolve_products attaches matches, skips non-product lines, dedupes searches", async () => {
  installFetch(handler());
  const d = await new JumboClient().getReceiptDetails("t-resolve", { resolveProducts: true });
  const [rkwr, actie, deposit, koek1, koek2] = d.items;

  assert.equal(rkwr.name, "ACME RKWR GELDER 250", "till text is unchanged");
  assert.equal(rkwr.match?.status, "resolved");
  assert.equal(rkwr.match?.confidence, "exact_price");
  assert.equal(rkwr.match?.sku, "A2");
  assert.equal(rkwr.match?.pack_size, "250 g");

  assert.equal(actie.match?.status, "not_product");
  assert.equal(deposit.match?.status, "not_product");
  assert.equal(koek1.match?.confidence, "exact_price");
  assert.equal(koek2.match?.sku, "K1");

  assert.equal(searches().length, 2, "identical lines share one search");
  assert.equal(d.product_resolution?.lines_searched, 2);
  assert.equal(d.product_resolution?.resolved_exact_price, 3);
  assert.equal(d.product_resolution?.not_product, 2);
});

test("the per-receipt cap is honoured and reported as over_cap", async () => {
  installFetch(handler());
  const d = await new JumboClient().getReceiptDetails("t-cap", { resolveProducts: true, maxResolveLines: 1 });
  assert.equal(searches().length, 1);
  assert.equal(d.items[0].match?.status, "resolved");
  assert.equal(d.items[3].match?.status, "over_cap");
  assert.equal(d.items[3].match?.confidence, "none");
  assert.equal(d.product_resolution?.over_cap, 2);
});

test("a failed search marks only that line and does not fail the receipt", async () => {
  installFetch(handler(true));
  const d = await new JumboClient().getReceiptDetails("t-fail", { resolveProducts: true });
  assert.equal(d.items[0].match?.status, "resolved");
  assert.equal(d.items[3].match?.status, "search_failed");
  assert.equal(d.items[4].match?.status, "search_failed");
  assert.equal(d.product_resolution?.search_failed, 2);
});

test("normalizeTillName leaves ambiguous product words unexpanded", () => {
  // SINAS (orange soda) and PINDA (peanuts) are real product words, not
  // unambiguous abbreviations; expanding them changes the product category.
  assert.equal(normalizeTillName("ACME SINAS").query, "acme sinas");
  assert.equal(normalizeTillName("ACME PINDA").query, "acme pinda");
});
