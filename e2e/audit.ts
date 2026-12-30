/**
 * Design rules, checked on every screen at the smallest common phone width
 * (360px), in English and Hindi:
 *  - nothing wider than the screen;
 *  - every button, link and field is at least 48×48px to tap (inline links in a sentence excepted);
 *  - no text smaller than 14px, and body text (paragraphs) at least 16px
 *    (except the A4 bill itself, [data-paper]: printed size, pinch to zoom);
 *  - no text cut off with "…" or clipped by its box (Hindi matras included);
 *  - no word glued to a number ("after6", "sending6pcs").
 */
import type { Page } from "@playwright/test";

type Problem = { rule: string; what: string };

export async function audit(page: Page): Promise<Problem[]> {
  return page.evaluate(() => {
    const out: { rule: string; what: string }[] = [];
    const describe = (el: Element) => {
      const name = el.getAttribute("aria-label") || (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 50) || (el as HTMLInputElement).placeholder || el.tagName.toLowerCase();
      return `<${el.tagName.toLowerCase()}> "${name}"`;
    };
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[inert],[aria-hidden=true]");
    };

    // Overflow
    const doc = document.scrollingElement ?? document.documentElement;
    if (doc.scrollWidth > window.innerWidth + 1) out.push({ rule: "overflow", what: `page is ${doc.scrollWidth}px wide` });

    // Touch targets
    for (const el of document.querySelectorAll("a[href], button, input, select, textarea, [role=button]")) {
      if (!visible(el)) continue;
      const input = el as HTMLInputElement;
      if (el.tagName === "INPUT" && (input.type === "hidden" || input.type === "file")) continue;
      const s = getComputedStyle(el);
      if (s.display === "inline" && el.tagName === "A") continue; // a link inside a sentence
      let r = el.getBoundingClientRect();
      // A checkbox or radio counts with its label around it.
      if (el.tagName === "INPUT" && (input.type === "checkbox" || input.type === "radio")) r = (el.closest("label") ?? el).getBoundingClientRect();
      // A number box inside a stepper/label counts with its label.
      if (el.tagName === "INPUT" && el.closest("label") && r.height < 47.5) r = el.closest("label")!.getBoundingClientRect();
      if (r.height < 47.5 || r.width < 47.5) out.push({ rule: "touch target < 48px", what: `${describe(el)} ${Math.round(r.width)}×${Math.round(r.height)}` });
    }

    // Text size, clipping, glued numbers
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? "").trim();
      const el = n.parentElement;
      if (!text || !el || seen.has(el) || !visible(el)) continue;
      if (el.closest("script,style,noscript,svg,option")) continue;
      seen.add(el);
      const s = getComputedStyle(el);
      const px = parseFloat(s.fontSize);
      if (el.closest("[data-paper]")) {
        // The bill is a page of paper: small print by design, read by zooming.
      } else if (px < 13.9) out.push({ rule: "text < 14px", what: `"${text.slice(0, 40)}" ${px}px` });
      else if (px < 15.9 && el.closest("p") && !el.closest("small,time,[data-caption]") && text.length > 40) out.push({ rule: "body text < 16px", what: `"${text.slice(0, 40)}" ${px}px` });
      if (s.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1) out.push({ rule: "text cut off", what: `"${text.slice(0, 40)}"` });
      // Cut off by a box around it (a card with rounded, hidden overflow).
      const r = el.getBoundingClientRect();
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        const as = getComputedStyle(a);
        if (as.overflowX !== "hidden" && as.overflowX !== "clip") continue;
        const ar = a.getBoundingClientRect();
        if (r.right > ar.right + 1 || r.left < ar.left - 1) out.push({ rule: "text cut off by its box", what: `"${text.slice(0, 40)}"` });
        break;
      }
      if ((s.overflow === "hidden" || s.overflowY === "hidden") && el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0) out.push({ rule: "text clipped", what: `"${text.slice(0, 40)}"` });
    }
    // GSTINs and IFSC codes (on bills) are letters and digits by design.
    const all = document.body.innerText.replace(/\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/g, "").replace(/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, "");
    const glued = all.match(/[a-zऀ-ॿ]{3,}\d+|\d+(?:pcs|mtr|kg|nag|dabba|than|thaan)\b/gi);
    if (glued) for (const g of new Set(glued)) out.push({ rule: "word glued to number", what: g });
    return out;
  });
}
