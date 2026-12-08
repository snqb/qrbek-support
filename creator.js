import { decodePage, encodePage, inspectQr, normalizePage, paymentTarget } from "./payment.js?v=20261202-bank-routes";
import { formatExpiry } from "./page-expiry.js";
import { $, announce, bankById, copyText, formatAmount, requestPage } from "./page-ui.js";
import { initQrInputs } from "./creator-qr.js";
import { authorize, hasOwnerHint, shareUrl } from "./owner-passkey.js?v=20261208-owner-deletion";

const form = $("#payment-form");
const qr = initQrInputs(form);
const slug = $("#page-slug");
const lifetime = $("#page-lifetime");
const manage = $("#manage-links");
const dialog = $("#owner-dialog");
const confirmation = $("#owner-confirmation");
const deleteOwner = $("#owner-delete");
const ownerIntro = $(".owner-intro").textContent;
const status = $("#form-status");
const success = $("#success-panel");
const publish = $("#publish");
const useExisting = $("#use-existing");
const timedDisclosure = $("#publication-note").textContent;
let editing = null, saved = null, beforeEdit = null, listRequest = null;
let inventory = null;
let stale = false, dirty = false;
const permanent = () => lifetime.value === "permanent";
const publicAddress = (path) => new URL(shareUrl(path, true)).host + path;

function fields() {
  return { v: 1, title: $("#page-title").value, note: $("#page-note").value,
    amount: $("#page-amount").value, currency: "KGS", methods: qr.read() };
}

function loadFields(page) {
  $("#page-title").value = page?.title ?? "";
  $("#page-note").value = page?.note ?? "";
  $("#page-amount").value = page?.amount ?? "";
  $(".comment-toggle").open = Boolean(page?.note);
  $(".metadata-details").open = matchMedia("(min-width: 960px)").matches || Boolean(page?.title || page?.amount || page?.note);
  qr.load(page?.methods);
  announce(status, "");
}

function addressHint() {
  const value = slug.value.trim().toLowerCase();
  $("#slug-preview").textContent = permanent()
    ? editing && (!value || `/@${value}` === editing.path) ? "Адрес останется прежним." :
      value ? `${publicAddress(`/@${value}`)}${editing ? " · прежние адреса тоже будут работать" : ""}` : "Оставьте пустым для случайного адреса."
    : value ? `${location.host}/p/${value} · с уникальным кодом ссылки` : "Оставьте пустым для случайного адреса.";
}

function updateActions() {
  lifetime.disabled = !!editing;
  useExisting.hidden = !permanent() || !!editing || hasOwnerHint();
  publish.disabled = stale;
  publish.textContent = editing ? "Сохранить изменения" : !useExisting.hidden ? "Создать ссылку с новым ключом" : "Создать ссылку";
  $("#reset-form").textContent = editing ? "Отменить редактирование" : "Очистить";
  $("#owner-hint").hidden = !permanent();
  $("#publication-note").textContent = permanent() ? "Доступна всем по ссылке без ограничения срока. Фото не загружаются." : timedDisclosure;
  $("#builder-title").textContent = editing ? "Редактировать ссылку" : "Ссылка на оплату";
  announce($("#editing-address"), editing ? publicAddress(editing.path) : "");
  addressHint();
}

function showEditor() {
  success.hidden = true;
  form.hidden = false;
  slug.removeAttribute("aria-invalid");
  updateActions();
}

function editRecord(record) {
  if (qr.pending()) {
    announce($("#owner-status"), "Дождитесь распознавания фото в редакторе.", true);
    return;
  }
  if (editing && dirty && !window.confirm("Заменить несохранённые изменения опубликованной версией?")) return;
  if (!editing) beforeEdit = { page: fields(), slug: slug.value, lifetime: lifetime.value, dirty, success: !success.hidden };
  if (dialog.open) dialog.close();
  editing = record;
  stale = false;
  dirty = false;
  loadFields(record.page);
  slug.value = record.path.startsWith("/@") ? record.path.slice(2) : "";
  lifetime.value = "permanent";
  showEditor();
  $("#builder-title").focus();
}

function closeEdit() {
  const previous = beforeEdit;
  editing = null;
  stale = false;
  dirty = previous.dirty;
  beforeEdit = null;
  loadFields(previous.page);
  slug.value = previous.slug;
  lifetime.value = previous.lifetime;
  showEditor();
  if (previous.success) {
    success.hidden = false;
    form.hidden = true;
    $("#success-heading").focus();
  } else $("#builder-title").focus();
}

function listRow(record) {
  const row = document.createElement("li");
  row.className = "owner-row";
  const body = document.createElement("div"), name = document.createElement("strong"), address = document.createElement("a");
  name.textContent = record.page.title || "Оплата по QR";
  address.className = "owner-row-address";
  address.href = shareUrl(record.path, true);
  address.textContent = publicAddress(record.path);
  address.target = "_blank";
  address.rel = "noopener";
  const edit = document.createElement("button");
  edit.type = "button";
  edit.textContent = "Изменить";
  edit.setAttribute("aria-label", `Изменить ${record.path}`);
  edit.onclick = () => editRecord(record);
  body.append(name, address);
  row.append(body, edit);
  return row;
}

async function loadList() {
  if (listRequest) return;
  deleteOwner.hidden = true;
  const request = listRequest = new AbortController();
  const list = $("#owner-list"), message = $("#owner-status");
  list.replaceChildren();
  $("#retry-list").hidden = true;
  announce(message, "Подтвердите ключ доступа, чтобы открыть список.");
  try {
    const result = await authorize("authenticate", { kind: "list" }, { signal: request.signal });
    if (dialog.open && !request.signal.aborted) {
      inventory = result;
      list.replaceChildren(...result.pages.map(listRow));
      $(".owner-intro").textContent = ownerIntro;
      announce(message, result.pages.length ? "" : "У этого ключа пока нет постоянных ссылок.");
      deleteOwner.hidden = false;
      updateActions();
    }
  } catch (error) {
    if (!request.signal.aborted) {
      announce(message, error.message, true);
      $("#retry-list").hidden = false;
    }
  } finally {
    if (listRequest === request) listRequest = null;
  }
}

function openOwnerDialog(deepLink) {
  if (dialog.open) return;
  $(".owner-intro").textContent = deepLink
    ? "Чтобы удалить профиль владельца QRbek и его постоянные ссылки, откройте список с ключом доступа. Затем выберите «Удалить владельца и ссылки»."
    : ownerIntro;
  announce($("#owner-status"), "");
  $("#retry-list").hidden = !deepLink;
  dialog.showModal();
  $("#owner-heading").focus();
  if (!deepLink) loadList();
}

function clearOwnerDialog() {
  listRequest?.abort();
  listRequest = inventory = null;
  $("#owner-list").replaceChildren();
  $("#owner-list").inert = false;
  deleteOwner.hidden = true;
  deleteOwner.disabled = false;
  if (confirmation.open) confirmation.close();
}

manage.onclick = () => openOwnerDialog(false);
$("#close-links").onclick = () => { clearOwnerDialog(); dialog.close(); };
dialog.addEventListener("cancel", clearOwnerDialog);
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  clearOwnerDialog();
});
window.addEventListener("pagehide", () => {
  if (dialog.open) { clearOwnerDialog(); dialog.close(); }
});
$("#retry-list").onclick = loadList;
deleteOwner.onclick = () => {
  if (inventory && !listRequest) confirmation.showModal();
};
$("#owner-delete-cancel").onclick = () => confirmation.close();

function forgetDeletedRecords(owner) {
  const belongs = record => record && owner.pages.some(page => page.id === record.id);
  if (belongs(saved)) {
    saved = null;
    $("#edit-published").hidden = true;
    $("#open-link").removeAttribute("href");
    for (const id of ["published-url", "success-title", "success-summary", "success-expiry"]) $(`#${id}`).textContent = "";
    if (beforeEdit?.success) beforeEdit = { page: null, slug: "", lifetime: "permanent", dirty: false, success: false };
    if (!success.hidden) {
      loadFields(null);
      slug.value = "";
      dirty = false;
      showEditor();
    }
  }
  if (belongs(editing)) closeEdit();
  updateActions();
}

$("#owner-delete-confirm").onclick = async () => {
  if (!confirmation.open || !dialog.open || !inventory || listRequest) return;
  const owner = inventory;
  const request = listRequest = new AbortController();
  confirmation.close();
  deleteOwner.disabled = true;
  $("#owner-list").inert = true;
  const message = $("#owner-status");
  announce(message, "Подтвердите удаление тем же ключом доступа.");
  try {
    await authorize("authenticate", { kind: "delete-owner", ownerId: owner.ownerId }, { signal: request.signal });
    if (request.signal.aborted || !dialog.open) return;
    forgetDeletedRecords(owner);
    inventory = null;
    $("#owner-list").replaceChildren();
    deleteOwner.hidden = true;
    announce(message, "Профиль владельца и его постоянные ссылки удалены.");
    $("#close-links").focus();
  } catch (error) {
    if (!request.signal.aborted && dialog.open) {
      announce(message, error.message, true);
      deleteOwner.disabled = false;
      deleteOwner.focus();
    }
  } finally {
    if (listRequest === request) {
      listRequest = null;
      deleteOwner.disabled = false;
      $("#owner-list").inert = false;
    }
  }
};
lifetime.addEventListener("change", updateActions);
slug.addEventListener("input", () => { slug.removeAttribute("aria-invalid"); addressHint(); });
form.addEventListener("input", () => { dirty = true; });
form.addEventListener("click", (event) => { if (event.target.closest(".remove-method, #add-method")) dirty = true; });
$("#reset-form").onclick = () => {
  if (editing) return closeEdit();
  form.reset();
  loadFields(null);
  dirty = false;
  showEditor();
};
$("#create-again").onclick = () => {
  editing = saved = beforeEdit = null;
  dirty = stale = false;
  slug.value = "";
  announce(status, "");
  showEditor();
  $("#builder-title").focus();
};
$("#edit-published").onclick = () => editRecord(saved);
$("#copy-link").onclick = () => copyText($("#published-url").textContent, $("#copy-link"));
$("#share-link").onclick = async () => {
  const url = $("#published-url").textContent;
  if (!navigator.share) return copyText(url, $("#share-link"), "Ссылка скопирована");
  try { await navigator.share({ title: "QRbek — страница оплаты", url }); }
  catch (error) { if (error.name !== "AbortError") $("#copy-link").focus(); }
};

function draftPage() {
  if (qr.pending()) throw new Error("Дождитесь распознавания фото.");
  const page = fields();
  page.amount = page.amount.trim().replace(",", ".");
  return normalizePage(page);
}

$("#preview-page").onclick = () => {
  try {
    const payload = encodePage(draftPage());
    announce(status, "");
    window.open(`/pay.html#p=${payload}`, "_blank", "noopener");
  } catch (error) { announce(status, error.message, true); }
};

async function timedPage(page, alias) {
  const result = await requestPage("/api/pages", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ page, expiresInDays: Number(lifetime.value), ...alias }) });
  if (typeof result.id !== "string" || !/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(result.id) ||
    (result.path !== `/p/${result.id}` && !new RegExp(`^/p/${result.id}\\?key=[a-f0-9]{32}$`).test(result.path))) {
    throw new Error("Сервер вернул некорректный адрес страницы.");
  }
  return result;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (form.hasAttribute("aria-busy") || stale) return;
  const mode = !useExisting.hidden && event.submitter !== useExisting ? "register" : "authenticate";
  const prompt = new AbortController();
  const cancel = $("#cancel-confirm");
  cancel.onclick = () => prompt.abort();
  const controls = [...form.elements, manage].filter((control) => !control.disabled);
  controls.forEach((control) => { control.disabled = true; });
  form.setAttribute("aria-busy", "true");
  announce(status, "Проверяем данные…");
  try {
    const page = draftPage();
    const value = slug.value.trim().toLowerCase();
    if (value && !/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(value)) {
      slug.setAttribute("aria-invalid", "true");
      throw new Error("Адрес: от 3 до 32 латинских букв, цифр или дефисов. Дефис не может быть первым или последним.");
    }
    const alias = value && (!editing || `/@${value}` !== editing.path) ? { slug: value } : {};
    for (const method of page.methods) {
      const inspected = await inspectQr(method.value);
      method.bankId = bankById.has(inspected.bankId) ? inspected.bankId : "";
      if (inspected.kind === "sbp" && page.amount) throw new Error("Для СБП оставьте сумму страницы пустой.");
      await paymentTarget(method.value, page.amount, "");
    }
    const onSaving = () => {
      cancel.hidden = true;
      announce(status, "Сохраняем ссылку…");
    };
    if (permanent()) {
      cancel.disabled = false;
      cancel.hidden = false;
    }
    announce(status, permanent() ? "Подтвердите ключ доступа в системном окне." : "Создаём ссылку…");
    const operation = editing ? { kind: "update", id: editing.id, revision: editing.revision, page, ...alias } : { kind: "create", page, ...alias };
    const result = permanent() ? await authorize(mode, operation, {
      signal: prompt.signal, onSaving, currentPath: editing?.path,
    }) : await timedPage(page, alias);
    const url = shareUrl(result.path, permanent());
    $("#success-heading").textContent = editing ? "Изменения сохранены" : "Ссылка готова";
    $("#success-title").textContent = page.title || "Оплата по QR";
    $("#success-summary").textContent = `${page.methods.length} QR${page.amount ? ` · ${formatAmount(page.amount)} сом` : ""}`;
    $("#success-expiry").textContent = permanent() ? "Постоянная ссылка" : formatExpiry(result.expiresAt);
    $("#published-url").textContent = url;
    $("#open-link").href = url;
    saved = permanent() ? result : null;
    $("#edit-published").hidden = !saved;
    editing = beforeEdit = null;
    dirty = false;
    form.hidden = true;
    success.hidden = false;
    $("#success-heading").focus();
  } catch (error) {
    if (error.code === "slug_taken") slug.setAttribute("aria-invalid", "true");
    stale = error.code === "revision_conflict";
    announce(status, prompt.signal.aborted ? "Подтверждение отменено. Черновик остался в форме." :
      stale ? "Ссылка уже изменена. Ваши правки остались здесь. Откройте текущую версию в «Моих ссылках»." : error.message, true);
  } finally {
    cancel.hidden = true;
    cancel.onclick = null;
    controls.forEach((control) => { control.disabled = false; });
    form.removeAttribute("aria-busy");
    updateActions();
    if (slug.hasAttribute("aria-invalid")) slug.focus();
  }
});

let draft = null;
if (location.hash.startsWith("#draft=")) {
  try { draft = decodePage(decodeURIComponent(location.hash.slice(7))); } catch { /* Unreadable draft: start empty. */ }
}
loadFields(draft);
updateActions();
if (location.hash === "#delete-owner") openOwnerDialog(true);
window.addEventListener("hashchange", () => {
  if (location.hash.startsWith("#draft=")) location.reload();
  else if (location.hash === "#delete-owner") openOwnerDialog(true);
});
