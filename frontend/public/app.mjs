import { icon } from './art.mjs';
import { esc } from './format.mjs';
import { newActivity, project } from './model.mjs';
import { Camera, drawMap } from './map.mjs';
import { focusFor, sidebar } from './panels.mjs';
import { board, searchResults, timeline, transport } from './views.mjs';
import { getJSON, watch } from './watch.mjs';
import { example } from './example.mjs';

const $ = (s) => document.querySelector(s);
const camera = new Camera();
const mobile = matchMedia('(max-width: 850px)');
const portrait = matchMedia('(max-width: 640px)');
const query = new URLSearchParams(location.search);
const footer = $('#footer'),
  side = $('aside'),
  view = $('#view');
let live, model, ui, workspace;
let workspaces = [];
let listing, playback, retry, stop;
let status = 'Connecting';
let requested = Number(query.get('event'));
if (!Number.isSafeInteger(requested) || requested < 1) requested = 0;

function initial() {
  return {
    tab: 'map',
    panel: 'activity',
    stack: [],
    limit: 45,
    filter: 'all',
    scope: 'overview',
    end: null,
    window: mobile.matches ? 12 : 24,
    speed: 1,
    playing: false,
    cursor: null,
    frozen: false,
    example: false,
    journal: null,
    history: '',
    showSide: false,
  };
}
ui = initial();
document.querySelectorAll('[data-icon]').forEach((el) => {
  el.innerHTML = icon(el.dataset.icon);
});

function address() {
  const url = new URL(location.href);
  if (workspace) url.searchParams.set('workspace', workspace.id);
  else url.searchParams.delete('workspace');
  if (ui.cursor !== null || requested) url.searchParams.set('event', ui.cursor ?? requested);
  else url.searchParams.delete('event');
  history.replaceState(null, '', url);
}

function connection() {
  const badge = $('#connection'),
    button = $('[data-action="freeze"]');
  const halted = ui.frozen && !ui.playing;
  const label = ui.example ? 'Example' : ui.playing ? 'Replay' : halted ? 'Paused' : status;
  badge.textContent = label;
  badge.dataset.state = label;
  badge.title = ui.history;
  button.disabled = !model;
  const play = halted || (ui.example && !ui.playing);
  button.innerHTML = icon(play ? 'play' : 'pause', 16);
  button.title = play ? (ui.example ? 'Play example' : 'Resume live updates') : 'Pause updates';
  button.setAttribute('aria-label', button.title);
  const warning =
    status === 'Stale'
      ? 'Hub unavailable. Showing the last saved state.'
      : ui.history === 'Journal unavailable'
        ? 'Journal unavailable. Showing snapshot history.'
        : ui.missingEvent
          ? 'That event is unavailable. Showing the current workspace.'
          : ui.example
            ? 'Example workspace · Illustrative events only'
            : '';
  $('#notice').hidden = !warning;
  $('#notice').textContent = warning;
}

function nav() {
  const narrow = mobile.matches && ui.showSide;
  $('main').classList.toggle('show-side', narrow);
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.setAttribute('aria-pressed', button.dataset.tab === (narrow ? 'activity' : ui.tab));
  }
}

function unavailable(text, detail) {
  camera.mount(null);
  view.className = 'map';
  view.innerHTML = `<div class="blank"><img src="/mark.svg" alt="">
    <h1>${esc(text)}</h1><p>${esc(detail)}</p>
    <div class="group"><button class="btn" data-action="reload">${icon('reset', 16)} Retry</button>
      <button class="btn primary" data-action="example">View example</button></div></div>`;
  side.hidden = footer.hidden = true;
  $('main').classList.remove('show-side');
}

function pickOptions() {
  const choices = workspaces.map(
    (w) => `<option value="${esc(w.id)}">${esc(w.name || w.id)}${w.unreachable ? ' (offline)' : ''}</option>`,
  );
  if (!choices.length) choices.push('<option value="">Connect to Hub</option>');
  else if (!workspace) choices.unshift('<option value="" disabled>Select workspace</option>');
  choices.push('<option value="example">Example · Payment handoff</option>');
  const select = $('#workspace');
  const markup = choices.join('');
  if (select.innerHTML !== markup) select.innerHTML = markup;
  select.value = workspace?.id ?? '';
  select.title = select.selectedOptions[0]?.textContent ?? '';
}

async function list() {
  clearTimeout(retry);
  listing?.abort();
  listing = new AbortController();
  const { signal } = listing;
  try {
    const { workspaces: items, preferred } = await getJSON('/api/workspaces', signal);
    if (signal.aborted) return;
    workspaces = items.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    pickOptions();
    if (workspace) return;
    const chosen = query.get('workspace') || preferred;
    const next = chosen
      ? workspaces.find((w) => w.id === chosen)
      : (workspaces.find((w) => !w.unreachable) ?? workspaces[0]);
    if (next) return select(next);
    status = 'Waiting';
    if (chosen)
      unavailable(
        'Workspace not found',
        'Select a different workspace or check the Hub address. This page will retry automatically.',
      );
    else
      unavailable(
        'No workspaces yet',
        'Create or join a workspace in Unicomplex. This page will reconnect automatically.',
      );
  } catch {
    if (signal.aborted || workspace) return;
    status = 'Unavailable';
    workspaces = [];
    pickOptions();
    unavailable(
      'Waiting for the Hub',
      'Start Unicomplex or check the configured Hub address. This page will retry automatically.',
    );
  }
  connection();
  retry = setTimeout(list, 5000);
}

function select(next) {
  stop?.();
  stop = null;
  clearTimeout(retry);
  clearTimeout(playback);
  model = live = null;
  ui = initial();
  workspace = next;
  $('#results').replaceChildren();
  $('#query').value = '';
  camera.mount(null);
  camera.reset();
  side.innerHTML = footer.innerHTML = '';
  side.hidden = footer.hidden = true;
  view.className = 'map';
  view.innerHTML = '<div class="blank"><h1>Reading workspace…</h1></div>';
  status = 'Connecting';
  nav();
  pickOptions();
  connection();
  if (!next) return list();
  address();
  document.title = (next.name || 'Workspace') + ' · Unicomplex';
  if (next.id === 'example') {
    const { snapshot, journal } = example();
    ui.example = true;
    ui.history = 'Event journal';
    status = 'Example';
    return receive(project(snapshot, journal), snapshot, journal);
  }
  stop = watch(next, receive, (state, history) => {
    status = state;
    if (!ui.frozen) ui.history = history;
    if (state === 'Unavailable' && !model)
      unavailable('Workspace unavailable', 'Check the Hub connection or select a different workspace.');
    connection();
  });
}

function receive(next, snapshot, journal, source = 'Event journal') {
  const old = live;
  live = { model: next, snapshot, journal, source };
  if (ui.frozen) return;
  model = next;
  ui.history = source;
  ui.journal = journal;
  if (requested && source !== 'Loading history' && source !== 'Journal unavailable') {
    const target = requested;
    requested = 0;
    if (journal && target <= journal.length) return seek(target);
    ui.missingEvent = true;
  }
  const comparable = old && Boolean(old.journal) === Boolean(journal);
  render(comparable ? newActivity(old.model.events, model.events) : []);
  if (!requested) address();
}

function render(pulse = [], dragging = false) {
  if (!model) return;
  const focused = document.activeElement;
  const token =
    focused && [...focused.attributes].find((attr) => attr.name.startsWith('data-') || attr.name === 'id');
  const sidebarPane = $('.side-scroll');
  const scroll = sidebarPane?.scrollTop ?? 0;
  const first =
    scroll > 0 &&
    [...sidebarPane.querySelectorAll('.event-row')].find(
      (row) => row.getBoundingClientRect().bottom > sidebarPane.getBoundingClientRect().top,
    );
  const offset = first && first.getBoundingClientRect().top;
  const scroller = $('.board, .lane-scroll');
  const left = scroller?.scrollLeft ?? 0,
    top = scroller?.scrollTop ?? 0;
  const item = ui.stack.at(-1);
  const expanded =
    item && item === ui.inspected
      ? [...side.querySelectorAll('details[open]')].map((el) => el.dataset.section)
      : [];
  ui.inspected = item;
  const followEnd =
    ui.tab === 'timeline' &&
    ui.end === null &&
    (!scroller || scroller.scrollWidth - scroller.clientWidth - left < 2);
  const selected = focusFor(model, item);
  const focus =
    selected.length || !ui.frozen ? selected : focusFor(model, { kind: 'event', id: model.events.at(-1)?.key });
  nav();
  view.className = ui.tab;
  view.innerHTML =
    ui.tab === 'map'
      ? drawMap(model, ui.scope, focus, pulse, portrait.matches)
      : ui.tab === 'timeline'
        ? timeline(model, ui)
        : board(model, item?.id);
  side.hidden = footer.hidden = false;
  side.innerHTML = sidebar(model, ui);
  for (const el of side.querySelectorAll('details')) el.open = expanded.includes(el.dataset.section);
  if (!dragging) footer.innerHTML = transport(model, ui);
  else {
    // Keep the actual range input mounted while the pointer is captured.
    const current = document.createElement('div');
    current.innerHTML = transport(model, ui);
    for (const key of ['.position', '.bars']) $(key).replaceWith(current.querySelector(key));
  }
  if ($('#search').open) $('#results').innerHTML = searchResults(model, $('#query').value);
  connection();
  camera.mount($('#camera'));
  const next = $('.board, .lane-scroll');
  if (next) {
    next.scrollTop = top;
    if (followEnd) {
      const last = [...next.querySelectorAll('.mark')].find((el) => el.dataset.event === model.events.at(-1)?.key);
      next.scrollLeft = last ? last.getBoundingClientRect().right - next.getBoundingClientRect().right + 10 : 0;
    } else next.scrollLeft = left;
  }
  const pane = $('.side-scroll');
  pane.scrollTop = scroll;
  // Keep an older message in view when fresh activity arrives above it.
  if (first) {
    const anchor = pane.querySelector('[data-event="' + CSS.escape(first.dataset.event) + '"]');
    if (anchor) pane.scrollTop += anchor.getBoundingClientRect().top - offset;
  }
  if (token && !focused.isConnected) {
    const match = document.querySelector('[' + token.name + '="' + CSS.escape(token.value) + '"]');
    match?.focus({ preventScroll: true });
  }
}

function inspect(kind, id) {
  const previous = ui.stack.at(-1);
  if (previous?.id !== id || previous?.kind !== kind) ui.stack.push({ kind, id });
  ui.showSide = true;
  ui.limit = 45;
  if (ui.playing) pause();
  render([focusFor(model, ui.stack.at(-1))]);
  $('.side-scroll').scrollTop = 0;
  if (mobile.matches) $('[data-action="return"]')?.focus();
}

function pause() {
  clearTimeout(playback);
  ui.missingEvent = false;
  ui.playing = false;
  ui.frozen = true;
  if (ui.journal && ui.cursor === null) ui.cursor = ui.journal.length;
}

function resume() {
  clearTimeout(playback);
  ui.missingEvent = false;
  ui.frozen = ui.playing = false;
  ui.cursor = null;
  ui.journal = live.journal;
  ui.history = live.source;
  model = live.model;
  ui.end = null;
  ui.stack = [];
  render();
  address();
}

function seek(index, dragging = false) {
  if (!ui.journal) return;
  ui.missingEvent = false;
  ui.frozen = true;
  ui.cursor = Math.max(1, Math.min(ui.journal.length, index));
  ui.stack = [];
  ui.end = null;
  ui.filter = 'all';
  model = project(live.snapshot, ui.journal.slice(0, ui.cursor));
  const row = model.events.at(-1);
  if (ui.cursor === ui.journal.length) ui.playing = false;
  render(dragging ? [] : [[row.agentId, row.otherId]], dragging);
  if (!dragging) address();
  $('.side-scroll').scrollTop = 0;
}

function step() {
  if (!ui.playing) return;
  seek(ui.cursor + 1);
  if (ui.playing) playback = setTimeout(step, 1000 / ui.speed);
}

function play() {
  if (!ui.journal) return;
  if (ui.playing) {
    pause();
    render();
    return;
  }
  ui.playing = true;
  if (ui.cursor === null || ui.cursor === ui.journal.length) seek(1);
  else render();
  playback = setTimeout(step, 1000 / ui.speed);
}

function showSearch() {
  if (!model) return;
  $('#query').value = '';
  $('#results').innerHTML = searchResults(model, '');
  $('#search').showModal();
  $('#query').focus();
}

function action(key) {
  if (key === 'help') return $('#help').showModal();
  if (key === 'close') return $('dialog[open]')?.close();
  if (key === 'example') {
    $('dialog[open]')?.close();
    requested = 0;
    return select({ id: 'example', name: 'Example' });
  }
  if (key === 'reload') return select(workspace);
  if (!model) return;
  switch (key) {
    case 'search':
      return showSearch();
    case 'in':
      return camera.adjust(1.2);
    case 'out':
      return camera.adjust(1 / 1.2);
    case 'fit':
      return camera.reset();
    case 'overview':
      return inspect('overview', 'workspace');
    case 'return':
    case 'dismiss':
      if (key === 'return') ui.stack.pop();
      else ui.stack = [];
      if (!ui.stack.length && key === 'dismiss') ui.showSide = false;
      break;
    case 'activity':
    case 'handoffs':
      ui.panel = key;
      ui.limit = 45;
      break;
    case 'clear':
      ui.filter = 'all';
      break;
    case 'more':
      ui.limit += 45;
      break;
    case 'older':
      ui.end = Math.max(1, (ui.end ?? model.events.length) - ui.window);
      break;
    case 'newer':
      ui.end = ui.end + ui.window >= model.events.length ? null : ui.end + ui.window;
      break;
    case 'current':
      return inspect('event', model.events.at(-1).key);
    case 'freeze':
      if (ui.example) return play();
      if (ui.frozen && !ui.playing) return resume();
      pause();
      address();
      break;
    case 'play':
      return play();
    case 'live':
      return resume();
    case 'speed':
      ui.speed = ui.speed === 4 ? 1 : ui.speed * 2;
      break;
    case 'previous':
    case 'next':
      if (!ui.journal) return;
      pause();
      return seek(ui.cursor + (key === 'next' ? 1 : -1));
  }
  render();
  if (['activity', 'handoffs', 'return', 'dismiss', 'clear'].includes(key)) $('.side-scroll').scrollTop = 0;
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  const d = button.dataset;
  if (d.tab) {
    if (!model) return;
    ui.showSide = d.tab === 'activity';
    if (!ui.showSide) ui.tab = d.tab;
    ui.stack = [];
    return render();
  }
  if (d.action) return action(d.action);
  if (d.seek) {
    pause();
    ui.showSide = false;
    ui.panel = 'activity';
    return seek(Number(d.seek));
  }
  for (const kind of ['agent', 'task', 'event', 'impact']) {
    if (d[kind] !== undefined) {
      $('#search').close();
      return inspect(kind, d[kind]);
    }
  }
});

document.addEventListener('input', ({ target }) => {
  if (target.id === 'seek') {
    pause();
    seek(Number(target.value), true);
  }
  if (target.id === 'query') $('#results').innerHTML = searchResults(model, target.value);
});

document.addEventListener('change', ({ target }) => {
  if (target.id === 'workspace') {
    requested = 0;
    query.delete('workspace');
    if (target.value === 'example') return action('example');
    return select(workspaces.find((w) => w.id === target.value));
  }
  if (target.id === 'seek') {
    pause();
    return seek(Number(target.value));
  }
  if (target.id === 'filter') {
    ui.filter = target.value;
    ui.limit = 45;
    $('.side-scroll').scrollTop = 0;
  }
  if (target.id === 'scope') {
    ui.scope = target.value;
    ui.stack = [];
    camera.reset();
  }
  if (target.id === 'window') {
    ui.window = Number(target.value);
    ui.end = null;
  }
  render();
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || $('dialog[open]') || e.target.matches('input,select')) return;
  const key = {
    '/': 'search',
    '?': 'help',
    Escape: 'dismiss',
    ArrowLeft: 'previous',
    ArrowRight: 'next',
    ' ': 'freeze',
  }[e.key];
  if (!key || (e.key === ' ' && e.target.closest('button'))) return;
  e.preventDefault();
  action(key);
});
$('#workspace').addEventListener('pointerdown', () => {
  if (workspace) list();
});
mobile.addEventListener('change', nav);
portrait.addEventListener('change', () => {
  camera.reset();
  render();
});
if (query.get('workspace') === 'example') select({ id: 'example', name: 'Example' });
list();
