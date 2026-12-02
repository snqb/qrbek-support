import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BANKS, inspectQr, paymentTarget } from "./payment.js";
import { PageStore } from "./page-store.ts";
import { createHandler } from "./server.ts";

const tlv = (tag: string, value: string) => tag + String(value.length).padStart(2, "0") + value;

function sample(bankId: string, options: { locked?: boolean; fixed?: string } = {}) {
  const merchant = tlv("00", `qr.${bankId}.kg`) + tlv("10", `DEMO-${bankId}`) +
    (options.locked ? tlv("12", "12") : "");
  const body = "000201010211" + tlv("32", merchant) + "5204999953034175802KG" +
    tlv("59", "QRBEK DEMO") + (options.fixed ? tlv("54", options.fixed) : "");
  return body + "6304" + createHash("sha256").update(body).digest("hex").slice(-4).toUpperCase();
}

const origin = "https://qrbek.xyz";
const create = (
  handler: (request: Request) => Promise<Response>,
  value: string, amount: string, expiresInDays: number | null, slug?: string,
) => handler(new Request(`${origin}/api/pages`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({
    page: { v: 1, title: "QRbek demo", note: "", amount, currency: "KGS", methods: [
      { kind: "qr", label: "Demo", value, bankId: "" },
    ] },
    expiresInDays, ...(slug ? { slug } : {}),
  }),
}));

Deno.test("every catalog bank can issue a named permanent link and a seven-day request", async () => {
  const store = new PageStore({ path: ":memory:" });
  try {
    const handle = createHandler({ store, rateLimit: 100 });
    assert(BANKS.length >= 16);
    for (const bank of BANKS) {
      const exact = bank.prefix + encodeURIComponent(sample(bank.id));
      for (const [lifetime, amount, slug] of [[null, "", bank.id], [7, "320", undefined]] as const) {
        const response = await create(handle, exact, amount, lifetime, slug);
        assert.equal(response.status, 201, `${bank.id}: ${amount || "permanent"}`);
        const { id, path, expiresAt } = await response.json();
        assert.equal(expiresAt === null, lifetime === null);
        if (slug) assert.equal(path, `/@${slug}`);
        else assert.match(path, /^\/p\/[a-f0-9]{32}$/);
        const returned = await handle(new Request(`${origin}/api/pages/${id}`));
        assert.equal(returned.status, 200);
        const page = await returned.json();
        assert.equal(page.methods[0].value, exact);
        assert.equal(page.methods[0].bankId, bank.id);
        const target = await paymentTarget(exact, amount, "mbank");
        assert.equal(target.amountApplied, lifetime !== null);
        if (lifetime !== null) assert.equal((await inspectQr(target.qrText)).amount, "320.00");
      }
    }
  } finally {
    store.close();
  }
});

Deno.test("an optional handle is not required and fixed or locked amounts are not rewritten", async () => {
  const store = new PageStore({ path: ":memory:" });
  try {
    const handle = createHandler({ store });
    const neutral = "https://pay.payqr.kg/#" + encodeURIComponent(sample("simbank", { fixed: "32000" }));
    const permanent = await create(handle, neutral, "", null);
    assert.equal(permanent.status, 201);
    assert.match((await permanent.json()).path, /^\/p\/[a-f0-9]{32}$/);
    assert.equal((await create(handle, neutral, "320", 7)).status, 201);
    assert.equal((await create(handle, neutral, "321", 7)).status, 400);
    const locked = sample("bakai", { locked: true });
    assert.equal((await create(handle, locked, "", null)).status, 201);
    assert.equal((await create(handle, locked, "320", 7)).status, 400);
  } finally {
    store.close();
  }
});
