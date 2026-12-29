/** Solis wordmark element rendered beside the app icon in the settings window rail. */
export function solisWordmark(doc: Document): HTMLSpanElement {
  const el = doc.createElement('span');
  el.className = 'solis-brand-wordmark';
  el.setAttribute('aria-hidden', 'true');
  el.textContent = 'Solis';
  return el;
}
