import { Buffer } from "node:buffer";

const production = "https://qrbek.xyz";
// Play App Signing certificate published for kg.qrbek.pay on the associated tap host.
const playCertificate = "6E:B7:19:88:84:6B:E3:56:73:8D:2D:9E:64:74:67:4A:5D:C0:CD:4C:FA:9E:B6:DD:AA:DE:0B:C4:BA:65:AD:D4";
const androidOrigin = "android:apk-key-hash:" + Buffer.from(playCertificate.replaceAll(":", ""), "hex").toString("base64url");
const associations: Record<string, unknown> = {
  "/.well-known/apple-app-site-association": { webcredentials: { apps: ["Y8948MWVL4.kg.qrbek.QRbekIOS"] } },
  "/.well-known/assetlinks.json": [{
    relation: ["delegate_permission/common.get_login_creds"],
    target: { namespace: "android_app", package_name: "kg.qrbek.pay", sha256_cert_fingerprints: [playCertificate] },
  }],
};

export function associationDocument(path: string): unknown {
  return Object.hasOwn(associations, path) ? associations[path] : null;
}

/** Derive trust only from operator configuration, never from Host, Origin or client JSON. */
export function relyingParty(configuredOrigin?: string) {
  if (configuredOrigin === production) return { rpID: "qrbek.xyz", origins: [production, androidOrigin] };
  if (configuredOrigin) {
    const url = new URL(configuredOrigin);
    if (url.hostname === "localhost" && ["http:", "https:"].includes(url.protocol)) {
      return { rpID: "localhost", origins: [url.origin] };
    }
  }
  return null;
}
