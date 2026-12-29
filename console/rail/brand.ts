import { solisWordmark } from '../branding.ts';

/** Solis app icon and wordmark lockup; folds cleanly to the icon when the rail collapses. */
export function sidebarBrand(doc: Document): HTMLDivElement {
  const lockup = doc.createElement('div');
  lockup.className = 'companion-lockup';
  lockup.setAttribute('role', 'img');
  lockup.setAttribute('aria-label', 'Solis');

  const icon = doc.createElement('img');
  icon.className = 'solis-brand-icon';
  icon.src = './solis-icon.png';
  icon.alt = '';
  icon.width = 36;
  icon.height = 36;

  lockup.append(icon, solisWordmark(doc));
  return lockup;
}
