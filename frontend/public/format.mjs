import { icon } from './art.mjs';

// All Hub and URL strings go through this for both text and quoted attributes.
export const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

export function tool(action, glyph, label, options = '') {
  return `<button class="tool" data-action="${action}" title="${esc(label)}" aria-label="${esc(label)}" ${options}>${icon(glyph)}</button>`;
}

const time = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
export const clock = (iso) => time.format(new Date(iso));
export const date = (iso) => day.format(new Date(iso));
export const stamp = (iso) => (iso ? date(iso) + ', ' + clock(iso) : '—');
export const count = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
export const name = (model, id) => esc(model.agents.get(id)?.name ?? (id ? id.slice(0, 12) : 'Hub'));
