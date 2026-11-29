/* global document, matchMedia, location, localStorage, window, Element, Image, URL */
const root = document.documentElement;
const media = matchMedia('(prefers-color-scheme: dark)');
const theme = () => {
  root.dataset.resolvedTheme = media.matches ? 'dark' : 'light';
};
theme();
media.addEventListener('change', theme);

const base = document.body.dataset.siteBase;
const readKey = `brew:published-read:${location.origin}${base}`;
let read = new Set();
try {
  const saved = JSON.parse(localStorage.getItem(readKey) ?? '[]');
  if (Array.isArray(saved)) read = new Set(saved.filter((value) => typeof value === 'string'));
} catch {
  /* Reading works when storage is unavailable. */
}
function paintRead() {
  for (const element of document.querySelectorAll('[data-read-item]')) {
    element.classList.toggle('is-read', read.has(element.dataset.readItem));
    for (const link of element.querySelectorAll('a[data-read-key]'))
      link.setAttribute(
        'aria-label',
        link.textContent + (read.has(element.dataset.readItem) ? ' — read in this browser' : ''),
      );
  }
}
paintRead();
document.addEventListener('click', (event) => {
  const imageButton =
    event.target instanceof Element ? event.target.closest('button[data-image-url]') : null;
  if (imageButton) {
    const image = new Image();
    image.className = 'pub-story-image';
    image.alt = '';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener(
      'error',
      () => {
        image.replaceWith(imageButton);
        imageButton.textContent = 'Image could not load. Try again.';
      },
      { once: true },
    );
    image.src = imageButton.dataset.imageUrl;
    imageButton.replaceWith(image);
    return;
  }
  const link = event.target instanceof Element ? event.target.closest('a[data-read-key]') : null;
  if (!link) return;
  read.add(link.dataset.readKey);
  try {
    localStorage.setItem(readKey, JSON.stringify([...read]));
  } catch {
    document.getElementById('read-feedback').textContent =
      'This browser could not remember your read state.';
  }
  paintRead();
});
window.addEventListener('storage', (event) => {
  if (event.key !== readKey) return;
  try {
    const saved = JSON.parse(event.newValue ?? '[]');
    if (Array.isArray(saved)) read = new Set(saved);
    paintRead();
  } catch {
    /* Keep the current document usable. */
  }
});

const form = document.querySelector('.pub-search');
let searchVersion = 0;
form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const version = ++searchVersion;
  const query = document.getElementById('pub-query').value.trim();
  const results = document.getElementById('search-results');
  const status = document.getElementById('search-status');
  results.replaceChildren();
  if (!query) {
    status.textContent = 'Enter a search term.';
    return;
  }
  status.textContent = 'Searching public issues…';
  try {
    const pagefind = await import(`${base}pagefind/pagefind.js`);
    await pagefind.options({ baseUrl: base, noWorker: true });
    const found = await pagefind.search(query);
    const matches = await Promise.all(found.results.slice(0, 30).map((result) => result.data()));
    if (version !== searchVersion) return;
    for (const match of matches) {
      const url = new URL(match.url, location.origin);
      if (url.origin !== location.origin || !url.pathname.startsWith(base)) continue;
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = url.href;
      link.textContent = match.meta.title ?? 'Brew issue';
      item.append(link);
      results.append(item);
    }
    status.textContent = `${found.results.length} public ${found.results.length === 1 ? 'issue' : 'issues'} found.`;
  } catch {
    if (version === searchVersion)
      status.textContent = 'Search could not load. Submit again to retry.';
  }
});
