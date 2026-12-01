// These expressions run inside Chromium. Keeping them as source avoids injecting
// references to TypeScript loader helpers into the browser's execution context.
export const captureInteractions = String.raw`(() => {
  const record = (event) => {
    if (!window.characterizeManual || !event.isTrusted || !(event.target instanceof Element)) return;
    const target = event.target.closest("a[href],button,input,select,textarea,[role=button],[role=link],[role=tab]");
    if (!target || target.matches("input[type=password],input[autocomplete^=cc-],input[autocomplete*=password]")) return;
    const formField = target.matches("input:not([type=button]):not([type=submit]),select,textarea");
    if ((event.type === "change") !== formField) return;
    const field = target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement;
    const name = target.getAttribute("aria-label") || (field && target.labels?.[0]?.textContent) ||
      (formField ? "" : target.textContent) || target.getAttribute("title") || target.tagName.toLowerCase();
    const role = target.getAttribute("role") || target.tagName.toLowerCase();
    void window.characterizeInteraction({ name: name.slice(0, 120), role, at: Date.now() }).catch(() => {});
  };
  document.addEventListener("click", record, true);
  document.addEventListener("change", record, true);
})();`;

export const inspectPage = String.raw`(fixture => {
  const visible = el => !!el.getClientRects().length &&
    getComputedStyle(el).visibility === "visible" && !el.closest("[hidden],[aria-hidden=true]");
  const label = el => {
    const labelled = el.getAttribute("aria-labelledby")?.split(/\s+/).map(id => document.getElementById(id)?.textContent).join(" ");
    const field = el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement;
    return labelled || el.getAttribute("aria-label") || (field && el.labels?.[0]?.textContent) ||
      (!field && el.textContent) || el.getAttribute("title") || "";
  };
  const controlRole = el => el.getAttribute("role") ||
    (el.matches("a") ? "link" : el.matches("button,[type=button],[type=submit]") ? "button" :
      el.matches("select") ? "combobox" : el.matches("[type=checkbox]") ? "checkbox" :
      el.matches("[type=radio]") ? "radio" : "textbox");
  const select = query => [...document.querySelectorAll(query)].filter(visible).slice(0, 100);
  return {
    title: document.title,
    controls: select("a[href],button,input:not([type=hidden]):not([type=password]),select,textarea,[role=button],[role=link],[role=tab]")
      .filter(el => !el.matches(":disabled,[aria-disabled=true]"))
      .map(el => ({ role: controlRole(el), name: label(el).trim() })),
    regions: select("main,nav,section,article,[role=region]").map(el =>
      el.getAttribute("aria-label") || el.querySelector("h1,h2,h3")?.textContent || el.tagName.toLowerCase()),
    results: fixture ? select("[role=status]").map(el => el.textContent ?? "") : [],
  };
})`;
