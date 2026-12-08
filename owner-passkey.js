import { requestPage } from "./page-ui.js";
import { normalizePage } from "./payment.js?v=20261202-bank-routes";

const hintKey = "qrbek-owner-key-used";
const hintPrefix = `${hintKey}:`;
const memoryHints = new Set();
export function hasOwnerHint() {
  if (memoryHints.size) return true;
  try {
    if (localStorage.getItem(hintKey) === "1") return true; // Legacy installation.
    for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i)?.startsWith(hintPrefix)) return true;
  } catch { /* Storage can be disabled. */ }
  return false;
}

function updateHint(ownerId, deleted = false) {
  try {
    if (deleted) localStorage.removeItem(hintPrefix + ownerId);
    else localStorage.setItem(hintPrefix + ownerId, "1");
    localStorage.removeItem(hintKey);
    memoryHints.delete(ownerId);
  } catch {
    if (deleted) memoryHints.delete(ownerId);
    else memoryHints.add(ownerId);
  }
}

function decode(value) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

function encode(buffer) {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Safari and older Chromium understand WebAuthn but may not have its JSON helpers.
function parseOptions(json, register) {
  const parse = register ? PublicKeyCredential.parseCreationOptionsFromJSON :
    PublicKeyCredential.parseRequestOptionsFromJSON;
  if (parse) return parse.call(PublicKeyCredential, json);
  const options = { ...json, challenge: decode(json.challenge) };
  if (register) options.user = { ...json.user, id: decode(json.user.id) };
  for (const key of ["excludeCredentials", "allowCredentials"]) {
    if (json[key]) options[key] = json[key].map((item) => ({ ...item, id: decode(item.id) }));
  }
  return options;
}

function credentialJSON(credential) {
  if (credential.toJSON) return credential.toJSON();
  const source = credential.response;
  const response = { clientDataJSON: encode(source.clientDataJSON) };
  if (source.attestationObject) {
    response.attestationObject = encode(source.attestationObject);
    if (source.getTransports) response.transports = source.getTransports();
    if (source.getAuthenticatorData) response.authenticatorData = encode(source.getAuthenticatorData());
    if (source.getPublicKeyAlgorithm) response.publicKeyAlgorithm = source.getPublicKeyAlgorithm();
    const key = source.getPublicKey?.();
    if (key) response.publicKey = encode(key);
  } else {
    response.authenticatorData = encode(source.authenticatorData);
    response.signature = encode(source.signature);
    if (source.userHandle != null) response.userHandle = encode(source.userHandle);
  }
  return {
    id: credential.id, rawId: encode(credential.rawId), type: credential.type, response,
    authenticatorAttachment: credential.authenticatorAttachment ?? null,
    clientExtensionResults: credential.getClientExtensionResults(),
  };
}

const post = (path, value, signal) => requestPage(`/api/owner/${path}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value), signal,
});

function checkAbort(signal) {
  if (signal?.aborted) throw new DOMException("Отменено", "AbortError");
}

function managedRecord(record) {
  if (!record || typeof record.id !== "string" || !record.id || record.expiresAt !== null ||
    !Number.isSafeInteger(record.revision) || record.revision < 1 || typeof record.path !== "string" ||
    !/^\/(?:@[a-z0-9][a-z0-9-]{1,30}[a-z0-9]|p\/[a-f0-9]{32})$/.test(record.path)) {
    throw new Error("Сервер вернул некорректные данные постоянной ссылки.");
  }
  return { ...record, page: normalizePage(record.page) };
}

export async function authorize(mode, operation, { signal, onSaving, currentPath } = {}) {
  if (!window.isSecureContext || !window.PublicKeyCredential || !navigator.credentials?.get ||
    !navigator.credentials?.create) {
    throw new Error("Для ключа доступа откройте QRbek в браузере с поддержкой ключей доступа по HTTPS.");
  }
  const register = mode === "register";
  if (register && operation.kind !== "create") throw new Error("Для этого действия нужен существующий ключ доступа.");
  const start = await post("start", { mode, operation }, signal);
  checkAbort(signal);
  const publicKey = parseOptions(start.publicKey, register);
  let credential;
  try {
    credential = register ? await navigator.credentials.create({ publicKey, signal }) :
      await navigator.credentials.get({ publicKey, signal });
  } catch (error) {
    if (error.name === "NotAllowedError" || error.name === "AbortError") {
      throw new Error("Подтверждение отменено или ключ доступа недоступен.");
    }
    if (error.name === "InvalidStateError") throw new Error("Такой ключ уже есть. Используйте существующий ключ доступа.");
    if (error.name === "SecurityError") throw new Error("Этот адрес не поддерживает ключ QRbek. Откройте официальный сайт QRbek.");
    throw error;
  }
  checkAbort(signal);
  if (!credential) throw new Error("Ключ доступа не выбран.");
  const wire = credentialJSON(credential);
  const ownerId = register ? start.publicKey.user?.id : wire.response?.userHandle;
  if (typeof ownerId !== "string" || !ownerId) throw new Error("Ключ доступа не подтвердил владельца.");
  if (operation.kind === "delete-owner" && operation.ownerId !== ownerId) {
    throw new Error("Выберите тот ключ доступа, которым открыли этот список.");
  }
  onSaving?.();
  let result;
  try {
    result = await post("finish", { challengeId: start.challengeId, credential: wire }, signal);
  } catch (error) {
    // A verified registration is retained by the server even if the address is taken.
    checkAbort(signal);
    if (register && error.code === "slug_taken") updateHint(ownerId);
    if (operation.kind === "delete-owner" && !error.code) {
      throw new Error("Удаление не подтверждено. Проверьте соединение и откройте список заново.");
    }
    if (!error.code && operation.kind !== "list") {
      throw new Error("Нет ответа о сохранении. Проверьте «Мои ссылки», прежде чем повторить.");
    }
    throw error;
  }
  checkAbort(signal);
  let data;
  if (operation.kind === "list") {
    if (result?.ownerId !== ownerId || !Array.isArray(result.pages)) throw new Error("Сервер не подтвердил список этого владельца.");
    data = { ownerId, pages: result.pages.map(managedRecord) };
  } else if (operation.kind === "delete-owner") {
    if (result?.deleted !== true || Object.keys(result).length !== 1) throw new Error("Сервер не подтвердил удаление.");
    updateHint(ownerId, true);
    return result;
  } else {
    data = managedRecord(result);
    const update = operation.kind === "update";
    const expectedPath = operation.slug ? `/@${operation.slug}` : currentPath;
    if ((update && data.id !== operation.id) || data.revision !== (update ? operation.revision + 1 : 1) ||
      (expectedPath ? data.path !== expectedPath : !data.path.startsWith("/p/")) ||
      !samePage(data.page, operation.page)) {
      throw new Error("Ответ сервера не совпал с изменениями. Проверьте «Мои ссылки», прежде чем повторить.");
    }
  }
  updateHint(ownerId);
  return data;
}

function samePage(a, b) {
  return a.title === b.title && a.note === b.note && a.amount === b.amount && a.methods.length === b.methods.length &&
    a.methods.every((m, i) => m.value === b.methods[i].value && m.label === b.methods[i].label && m.bankId === b.methods[i].bankId);
}

export function shareUrl(path, permanent) {
  const origin = permanent && location.origin === "https://qrbek.xyz" ? "https://tap.qrbek.xyz" : location.origin;
  return origin + path;
}
