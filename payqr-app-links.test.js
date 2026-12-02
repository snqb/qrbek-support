import assert from "node:assert/strict";
import { inspectQr, paymentTarget } from "./payment.js";

const payload =
  "00020101021132360014c2c.simbank.kg1014DEMO-RECIPIENT5204999953034175802KG5910QRBEK DEMO63042142";
const fromPayQr = `https://pay.payqr.kg#${encodeURIComponent(payload)}`;

Deno.test("matched payer buttons prepare each exact published app route and legacy HTTPS route", async () => {
  const routes = [
    ["mbank", "elqr-mbank://payqr.kg#", "https://app.mbank.kg/qr/#"],
    ["optima", "elqr-optima://payqr.kg#", "https://mobile.optima24.kg/my-qr/confirm-screen?qr-url=#"],
    ["demir", "elqr-demirbank://payqr.kg#", "https://retail.demirbank.kg/#"],
    ["odengi", "elqr-obank://payqr.kg/#", "https://api.dengi.o.kg/#"],
    ["simbank", "elqr-simbank://payqr.kg#", "https://simbank.kg/scan_to_pay?payload=#"],
    ["kompanion", "elqr-kompanion://payqr.kg#", "https://24.kompanion.kg/qr/#"],
    ["kicb", "kicb-elqr://payqr.kg#", "https://bank.kicb.net/#"],
    ["finik", "elqr-finik://payqr.kg#", "https://qr.finik.kg/#"],
  ];
  for (const [bank, appPrefix, httpsPrefix] of routes) {
    const target = await paymentTarget(fromPayQr, "", bank);
    assert.equal(target.appUrl, appPrefix + encodeURIComponent(payload));
    assert.equal(target.url, httpsPrefix + encodeURIComponent(payload));
    assert.equal(target.qrText, fromPayQr);
    assert.equal((await inspectQr(target.url)).bankId, "simbank");
  }
});

Deno.test("a custom route requires a selected matching payer and validates QR before handing off", async () => {
  assert.equal((await paymentTarget(fromPayQr)).appUrl, undefined);
  for (const bank of ["bakai", "balance", "ab24", "megapay", "eldik", "nambaone", "dantepay"]) {
    const target = await paymentTarget(fromPayQr, "", bank);
    assert.equal(target.appUrl, undefined);
    assert(target.url.startsWith("https://"));
  }
  assert.equal((await paymentTarget("https://qr.nspk.ru/AS123456", "", "mbank")).appUrl, undefined);
  await assert.rejects(() => paymentTarget(fromPayQr, "", "bankasia"));
  await assert.rejects(() => paymentTarget(fromPayQr.replace("DEMO6304", "DENO6304"), "", "mbank"));
  const appUrl = (await paymentTarget(fromPayQr, "", "mbank")).appUrl;
  await assert.rejects(() => inspectQr(appUrl));
});

Deno.test("requested amount has the same validated payload in app, HTTPS fallback and recipient QR", async () => {
  const target = await paymentTarget(fromPayQr, "228.50", "odengi");
  const openedInApp = decodeURIComponent(new URL(target.appUrl).hash.slice(1));
  const https = await inspectQr(target.url);
  assert.equal(openedInApp, https.payload);
  assert.equal(https.amount, "228.50");
  assert.equal(https.bankId, "simbank");
  assert.equal((await inspectQr(target.qrText)).payload, openedInApp);
  assert(target.qrText.startsWith("https://simbank.kg/"));
});
