import assert from "node:assert/strict";
import { BANKS, inspectQr, paymentTarget } from "./payment.js";
import { createHandler } from "./server.ts";
import { PageStore } from "./page-store.ts";

const payloadBody =
  "00020101021132360014c2c.simbank.kg1014DEMO-RECIPIENT5204999953034175802KG5910QRBEK DEMO6304";
const payload = `${payloadBody}2142`;
const source = `https://pay.payqr.kg#${encodeURIComponent(payload)}`;

Deno.test("PayQR identifies a Simbank recipient but is never a sender route", async () => {
  assert(!BANKS.some((bank) => bank.id === "payqr"));
  for (
    const base of [
      "https://pay.payqr.kg", "https://pay.payqr.kg/",
      "https://payqr.kg", "https://payqr.kg/",
    ]
  ) {
    for (const checksum of ["2142", "0025"]) {
      const exactPayload = payloadBody + checksum;
      const fragment = encodeURIComponent(exactPayload);
      const input = `${base}#${fragment}`;
      const inspected = await inspectQr(input);
      assert.equal(inspected.bankId, "simbank");
      assert.equal(inspected.payload, exactPayload);
      const displayed = await paymentTarget(input);
      assert.equal(displayed.qrText, input);
      assert.equal(displayed.url, `https://simbank.kg/scan_to_pay?payload=#${fragment}`);
      const fromMbank = await paymentTarget(input, "", "mbank");
      assert.equal(fromMbank.url, `https://app.mbank.kg/qr/#${fragment}`);
      assert.equal((await inspectQr(fromMbank.url)).payload, exactPayload);
      assert.equal((await inspectQr(fromMbank.url)).bankId, "simbank");
    }
  }
});

Deno.test("PayQR rejects unsupported origin, path, fragment, merchant and checksum", async () => {
  const fragment = encodeURIComponent(payload);
  for (
    const invalid of [
      `http://pay.payqr.kg/#${fragment}`,
      `https://pay.payqr.kg.evil.example/#${fragment}`,
      `https://pay.payqr.kg@evil.example/#${fragment}`,
      `https://payqr.kg:443/#${fragment}`,
      `https://payqr.kg/mobile#${fragment}`,
      `https://payqr.kg/?x=1#${fragment}`,
      `elqr-simbank://payqr.kg#${fragment}`,
      "https://pay.payqr.kg/#",
      "https://pay.payqr.kg/#5904DEMO",
      `${source}#extra`,
      `${source}%20`,
      source.replace("%20", "%2520"),
      source.replace("%20", "%ZZ"),
      source.replace("%20", "%FF"),
      source.replace("DEMO6304", "DENO6304"),
      "https://pay.payqr.kg/#00020101021132370015unknown.example1014DEMO-RECIPIENT5204999953034175802KG5910QRBEK%20DEMO630474BB",
    ]
  ) {
    await assert.rejects(() => paymentTarget(invalid, "", "mbank"), undefined, invalid);
  }
});

Deno.test("publishing a PayQR recipient stores the original link and canonical merchant bank", async () => {
  const store = new PageStore({ path: ":memory:" });
  try {
    const handle = createHandler({ store });
    const created = await handle(new Request("http://localhost/api/pages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        page: {
          v: 1, title: "", note: "", amount: "", currency: "KGS",
          methods: [{ kind: "qr", label: "", value: source, bankId: "mbank" }],
        },
      }),
    }));
    assert.equal(created.status, 201);
    const { id } = await created.json();
    const returned = await handle(new Request(`http://localhost/api/pages/${id}`));
    assert.equal(returned.status, 200);
    assert.deepEqual((await returned.json()).methods, [
      { kind: "qr", label: "", value: source, bankId: "simbank" },
    ]);
  } finally {
    store.close();
  }
});
