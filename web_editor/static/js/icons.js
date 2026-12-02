// This project's own line icons (24 x 24, stroke based). Drawn for this editor; not taken from any other product.
const S = (body, extra = "") =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" ${extra}>${body}</svg>`;

export const ICONS = {
  logo: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#2a2a2f" stroke="#555" stroke-width="1"/><circle cx="12" cy="12" r="4.5" fill="#4aa3ff"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5" stroke="#555" stroke-width="1"/></svg>`,
  media: S(`<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18M8 5v4M13 5v4M18 5v4"/>`),
  cut: S(`<path d="M4 18h16"/><path d="M7 14l3-8M17 14l-3-8"/><circle cx="12" cy="6" r="1.2"/>`),
  edit: S(`<rect x="3" y="6" width="7" height="4" rx="1"/><rect x="11" y="6" width="10" height="4" rx="1"/><rect x="6" y="14" width="12" height="4" rx="1"/><path d="M10.5 3v18"/>`),
  fusion: S(`<circle cx="7" cy="7" r="3"/><circle cx="17" cy="17" r="3"/><circle cx="17" cy="7" r="2"/><path d="M9.5 8.5l5 6M15 7h-5"/>`),
  color: S(`<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>`),
  fairlight: S(`<path d="M3 12h2l2-6 3 12 3-15 3 15 2-6h3"/>`),
  deliver: S(`<path d="M5 10l7-7 7 7"/><path d="M12 3v13"/><path d="M4 17v3h16v-3"/>`),
  select: S(`<path d="M6 3l12 9-5.5 1.2L15 19l-2.4 1.2-2.6-5.7L6 18z"/>`),
  blade: S(`<path d="M5 19L18 6l1.5 1.5c-2 4-6 8.5-11 11.5z"/><path d="M4 20l1.5-1.5"/>`),
  split: S(`<path d="M12 3v18"/><rect x="3" y="8" width="7" height="8" rx="1"/><rect x="14" y="8" width="7" height="8" rx="1"/>`),
  snap: S(`<path d="M6 4v8a6 6 0 0 0 12 0V4"/><path d="M6 8h3M15 8h3"/>`),
  play: `<svg viewBox="0 0 24 24"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg>`,
  pause: `<svg viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" fill="currentColor"/><rect x="14" y="4" width="4" height="16" fill="currentColor"/></svg>`,
  stop: `<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" fill="currentColor"/></svg>`,
  rev: `<svg viewBox="0 0 24 24"><path d="M17 4L4 12l13 8z" fill="currentColor"/></svg>`,
  first: S(`<path d="M6 5v14"/><path d="M18 5l-9 7 9 7z" fill="currentColor"/>`),
  last: S(`<path d="M18 5v14"/><path d="M6 5l9 7-9 7z" fill="currentColor"/>`),
  prevf: S(`<path d="M15 6l-6 6 6 6"/>`),
  nextf: S(`<path d="M9 6l6 6-6 6"/>`),
  loop: S(`<path d="M4 12a6 6 0 0 1 6-6h9l-3-3M20 12a6 6 0 0 1-6 6H5l3 3"/>`),
  reset: S(`<path d="M4 12a8 8 0 1 0 2.5-5.8"/><path d="M4 4v4h4"/>`),
  youtube: S(`<rect x="2.5" y="6" width="19" height="12" rx="3"/><path d="M10 9.5v5l4.5-2.5z" fill="currentColor"/>`),
  vertical: S(`<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18.5h2"/>`),
};

export function icon(name) {
  return ICONS[name] || "";
}

export function fillIcons(root = document) {
  for (const el of root.querySelectorAll("[data-icon]")) el.innerHTML = icon(el.dataset.icon);
}
