import { BANKS } from "./payment.js?v=20261202-bank-routes";

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

export const bankById = new Map((BANKS || []).map((bank) => [bank.id, bank]));
export const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>'"]/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[
        char
      ],
  );

export const show = (node) => {
  if (node) node.hidden = false;
};
export const hide = (node) => {
  if (node) node.hidden = true;
};
export const setText = (node, text) => {
  if (node) node.textContent = text;
};
export const formatAmount = (value) =>
  String(value || "").replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, " ");
export const announce = (node, text, isError = false) => {
  if (!node) return;
  node.textContent = text;
  node.classList.toggle("is-error", isError);
  node.hidden = !text;
};

export async function requestPage(path, options = {}) {
  let response, data;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, 15_000);
  try {
    response = await fetch(path, {
      ...options,
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    data = await response.json();
  } catch {
    throw new Error(
      "Сервер недоступен. Проверьте соединение и попробуйте снова.",
    );
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
  if (!response.ok) {
    const error = new Error(data.message || "Не удалось обработать ссылку.");
    error.code = data.error;
    throw error;
  }
  return data;
}

const copyFeedback = new WeakMap();

export async function copyText(text, feedbackNode, feedback = "Скопировано") {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  if (feedbackNode) {
    const previous = copyFeedback.get(feedbackNode);
    const original = previous?.original ?? feedbackNode.textContent;
    if (previous) clearTimeout(previous.timer);
    feedbackNode.textContent = feedback;
    const timer = setTimeout(() => {
      feedbackNode.textContent = original;
      copyFeedback.delete(feedbackNode);
    }, 1600);
    copyFeedback.set(feedbackNode, { original, timer });
  }
}
