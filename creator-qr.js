import { inspectQr } from "./payment.js?v=20261202-bank-routes";
import { $, $$, announce, bankById, escapeHtml, hide, setText, show } from "./page-ui.js";

const emptyMethod = () => ({ kind: "qr", label: "", value: "", bankId: "" });
const methodTemplate = (method, index) =>
  `<article class="method-row" data-bank-id="${escapeHtml(method.bankId)}">
  <div class="method-row-head"><div class="method-row-title"><img class="bank-preview" alt="" width="24" height="24" hidden><span class="method-number">QR ${
    index + 1
  }</span><span class="method-bank-name"></span></div><button class="remove-method" type="button" aria-label="Удалить QR ${
    index + 1
  }">×</button></div>
  <button class="upload-qr" type="button"><svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 8h8v8H8z"/></svg><span class="upload-qr-copy"><span>Выбрать фото QR</span><small>Или перетащите одно фото сюда</small></span></button>
  <label class="field method-value-field"><span>Или ссылка / текст QR</span><textarea class="method-value" rows="2" maxlength="3000" spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="qr-status-${index}" placeholder="https://…">${
    escapeHtml(method.value)
  }</textarea></label>
  <p id="qr-status-${index}" class="method-status" role="status" aria-live="polite"></p>
  <details class="method-options" ${
    method.label ? "open" : ""
  }><summary>Название QR</summary><label class="field"><span class="sr-only">Название QR ${
    index + 1
  }</span><input class="method-label" type="text" maxlength="80" value="${
    escapeHtml(method.label)
  }" placeholder="Например, личный"></label></details>
</article>`;

export function initQrInputs(form) {
  const list = $("#methods-list");
  let methods = [];
  const renderMethods = () => {
    announce($("#methods-error"), "");
    list.innerHTML = methods.map(methodTemplate).join("");
    methods.forEach((method, index) => {
      const row = list.children[index];
      row._source = { ...method, displayed: $(".method-value", row).value, displayedLabel: $(".method-label", row).value };
      if (method.value) validateMethod(row, method.value.trim(), false);
      updateBankLogo(row);
    });
  };
  const collectMethods = () =>
    [...list.children].map((row) => ({
      kind: "qr",
      label: $(".method-label", row).value === row._source.displayedLabel
        ? row._source.label : $(".method-label", row).value.trim(),
      value: $(".method-value", row).value === row._source.displayed
        ? row._source.value : $(".method-value", row).value.trim(),
      bankId: row.dataset.bankId || "",
    }));
  const sync = () => {
    methods = collectMethods();
  };
  const validateMethod = async (row, value, announceResult = true) => {
    row.dataset.bankId = "";
    updateBankLogo(row);
    $(".method-value", row).removeAttribute("aria-invalid");
    if (!value) {
      announce($(".method-status", row), "");
      return;
    }
    const status = $(".method-status", row);
    const currentValue = value;
    announce(status, "Проверяем QR…");
    try {
      const inspected = await inspectQr(value);
      if ($(".method-value", row)?.value.trim() !== currentValue) return;
      if (inspected?.bankId && bankById.has(inspected.bankId)) {
        row.dataset.bankId = inspected.bankId;
        updateBankLogo(row);
      }
      status.textContent = inspected.name ||
        bankById.get(inspected.bankId)?.name || "QR распознан";
      status.classList.remove("is-error");
    } catch (error) {
      if ($(".method-value", row)?.value.trim() !== currentValue) return;
      status.textContent = announceResult
        ? (error.message || "Не удалось распознать QR")
        : "";
      status.classList.toggle("is-error", announceResult);
      $(".method-value", row).setAttribute(
        "aria-invalid",
        String(announceResult),
      );
    }
  };
  const updateBankLogo = (row) => {
    const id = row.dataset.bankId;
    const image = $(".bank-preview", row);
    const bank = bankById.get(id);
    setText($(".method-bank-name", row), bank?.name || "");
    if (!bank) {
      hide(image);
      return;
    }
    image.src = bank.icon || `/assets/banks/${bank.id}.png`;
    show(image);
  };
  list.addEventListener("input", (event) => {
    const row = event.target.closest(".method-row");
    if (!row) return;
    if (event.target.classList.contains("method-value")) {
      row._inputGeneration = (row._inputGeneration || 0) + 1;
      row._pendingUpload = null;
      const value = event.target.value.trim();
      row.dataset.bankId = "";
      updateBankLogo(row);
      event.target.removeAttribute("aria-invalid");
      announce($(".method-status", row), value ? "Проверяем QR…" : "");
      clearTimeout(row._inspectTimer);
      if (value) row._inspectTimer = setTimeout(() => validateMethod(row, value), 320);
    }
  });
  list.addEventListener("click", (event) => {
    if (!event.target.closest(".remove-method")) return;
    const row = event.target.closest(".method-row");
    if (list.children.length === 1) {
      announce($("#methods-error"), "Нужен хотя бы один QR.");
      return;
    }
    sync();
    methods.splice([...list.children].indexOf(row), 1);
    renderMethods();
  });
  $("#add-method").addEventListener("click", () => {
    sync();
    if (methods.length >= 8) {
      announce($("#methods-error"), "Можно добавить до 8 QR.");
      return;
    }
    methods.push(emptyMethod());
    renderMethods();
    $(".upload-qr", list.lastElementChild)?.focus();
  });
  const isBuilderBusy = () => form.getAttribute("aria-busy") === "true";
  const decodeUpload = (file, row) => {
    const generation = (row._inputGeneration || 0) + 1;
    row._inputGeneration = generation;
    row._pendingUpload = null;
    const isCurrent = () =>
      row.isConnected && row._inputGeneration === generation;
    const status = $(".method-status", row);
    const mime = String(file?.type || "");
    if (!file) {
      announce(status, "Перетащите одно фото QR.", true);
      return;
    }
    if (mime && !/^image\//i.test(mime)) {
      announce(status, "Выберите изображение QR-кода.", true);
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      announce(status, "Фото слишком большое (максимум 12 МБ).", true);
      return;
    }
    if (!globalThis.jsQR) {
      announce(status, "Декодер изображения пока недоступен.", true);
      return;
    }
    row._pendingUpload = generation;
    announce(status, "Распознаём QR…");
    const reader = new FileReader();
    reader.onerror = () => {
      if (!isCurrent()) return;
      row._pendingUpload = null;
      announce(status, "Не удалось прочитать изображение.", true);
    };
    reader.onload = () => {
      if (!isCurrent()) return;
      const image = new Image();
      image.onload = () => {
        if (!isCurrent()) return;
        row._pendingUpload = null;
        const max = 1800,
          scale = Math.min(1, max / Math.max(image.width, image.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(image.width * scale);
        canvas.height = Math.round(image.height * scale);
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const result = globalThis.jsQR(
          context.getImageData(0, 0, canvas.width, canvas.height).data,
          canvas.width,
          canvas.height,
          { inversionAttempts: "attemptBoth" },
        );
        if (!result?.data) {
          if (isCurrent()) announce(status, "QR-код на фото не найден.", true);
          return;
        }
        if (!isCurrent()) return;
        $(".method-value", row).value = result.data;
        announce(status, "QR найден");
        $(".method-value", row).dispatchEvent(
          new Event("input", { bubbles: true }),
        );
      };
      image.onerror = () => {
        if (!isCurrent()) return;
        row._pendingUpload = null;
        announce(status, "Не удалось открыть изображение.", true);
      };
      image.src = reader.result;
    };
    reader.readAsDataURL(file);
  };
  const rowFromEvent = (event) =>
    event.target instanceof Element
      ? event.target.closest(".method-row")
      : null;
  const isFileOnlyDrag = (event) => {
    const transfer = event.dataTransfer;
    if (!transfer) return false;
    return [...transfer.types].includes("Files") || transfer.files.length > 0;
  };
  const clearDropHighlight = () => {
    $$(".method-row", list).forEach((row) => {
      row._dragDepth = 0;
      row.classList.remove("is-drop-target");
    });
  };
  list.addEventListener("dragenter", (event) => {
    if (!isFileOnlyDrag(event)) return;
    event.preventDefault();
    const row = rowFromEvent(event);
    if (!row) return;
    row._dragDepth = (row._dragDepth || 0) + 1;
    row.classList.add("is-drop-target");
  });
  list.addEventListener("dragover", (event) => {
    if (!isFileOnlyDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = isBuilderBusy() ? "none" : "copy";
    const row = rowFromEvent(event);
    if (!row) return;
    if (!row.classList.contains("is-drop-target")) row._dragDepth = 1;
    row.classList.add("is-drop-target");
  });
  list.addEventListener("dragleave", (event) => {
    const row = rowFromEvent(event);
    if (!row) return;
    row._dragDepth = Math.max(0, (row._dragDepth || 1) - 1);
    if (!row._dragDepth) row.classList.remove("is-drop-target");
  });
  list.addEventListener("drop", (event) => {
    if (!isFileOnlyDrag(event)) {
      clearDropHighlight();
      return;
    }
    event.preventDefault();
    event._qrbekFileDropHandled = true;
    const row = rowFromEvent(event);
    clearDropHighlight();
    if (isBuilderBusy()) return;
    if (!row) {
      announce(
        $("#methods-error"),
        "Перетащите одно изображение на нужную карточку QR.",
        true,
      );
      return;
    }
    announce($("#methods-error"), "");
    const files = [...(event.dataTransfer?.files || [])];
    if (files.length !== 1) {
      row._inputGeneration = (row._inputGeneration || 0) + 1;
      row._pendingUpload = null;
      announce(
        $(".method-status", row),
        files.length > 1
          ? "Перетащите только одно изображение QR."
          : "Не удалось получить изображение. Перетащите одно фото QR.",
        true,
      );
      return;
    }
    decodeUpload(files[0], row);
  });
  window.addEventListener("dragover", (event) => {
    if (isFileOnlyDrag(event)) event.preventDefault();
  });
  window.addEventListener("drop", (event) => {
    if (!isFileOnlyDrag(event)) {
      clearDropHighlight();
      return;
    }
    event.preventDefault();
    clearDropHighlight();
    if (isBuilderBusy()) return;
    if (!event._qrbekFileDropHandled) {
      announce(
        $("#methods-error"),
        "Перетащите одно изображение на нужную карточку QR.",
        true,
      );
    }
  });
  window.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) clearDropHighlight();
  });
  window.addEventListener("dragend", clearDropHighlight);
  window.addEventListener("blur", clearDropHighlight);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") clearDropHighlight();
  });
  list.addEventListener("click", (event) => {
    if (!event.target.closest(".upload-qr")) return;
    const row = event.target.closest(".method-row");
    const upload = document.createElement("input");
    upload.type = "file";
    upload.accept = "image/*";
    upload.className = "upload-qr-input";
    upload.hidden = true;
    row.append(upload);
    upload.addEventListener(
      "change",
      () => upload.files[0] && decodeUpload(upload.files[0], row),
    );
    upload.click();
  });
  return {
    read: collectMethods,
    pending: () => [...list.children].some((row) => row._pendingUpload != null),
    load(values) {
      methods = values?.length ? values.slice() : [emptyMethod()];
      renderMethods();
    },
  };
}
