import { icon, color } from './art.mjs';
import { esc, name, count, clock, stamp, tool } from './format.mjs';
import { face, taskBadge } from './panels.mjs';
import { statuses } from './model.mjs';

export function board(model, selection) {
  const tasks = [...model.tasks.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const columns = ['open', 'in-progress', 'resolved', 'closed'].map((status) => {
    const group = tasks.filter((t) => t.status === status);
    const cards = group
      .map((task) => {
        const owner = model.agents.get(task.assignedTo);
        const pending = task.impacts.filter((i) => i.status === 'pending');
        return `<button class="task-card ${selection === task.id ? 'selected' : ''}" data-task="${esc(task.id)}">
        <strong>${esc(task.title)}</strong>
        ${task.blockers.length ? `<span class="warning">Waiting on ${count(task.blockers.length, 'task')}</span>` : ''}
        ${pending.length ? `<span class="warning">${icon('impacts', 14)}${pending.length} pending</span>` : ''}
        <span class="owner">${owner ? face(owner) + name(model, owner.id) : 'Unassigned'}</span>
        <span class="task-meta">${stamp(task.updatedAt)}${task.messages.length ? `<span>${icon('messages', 13)}${task.messages.length}</span>` : ''}</span>
      </button>`;
      })
      .join('');
    return `<section class="column"><h2><i class="dot ${status}"></i>${statuses[status]}<b>${group.length}</b></h2>
      ${cards || '<p class="empty">No tasks</p>'}</section>`;
  });
  return `<div class="view-heading"><div><h1>Tasks</h1><p>${tasks.length} total · ${tasks.filter((t) => t.status === 'resolved').length} resolved</p></div>
      <button class="btn" data-action="search">${icon('search', 16)} Find task</button></div>
    <div class="board">${columns.join('')}</div>`;
}

// An equal distance represents one recorded event, not a duration. This keeps
// bursts and intervals with no observations from distorting one another.
export function timeline(model, ui) {
  const end = Math.min(ui.end ?? model.events.length, model.events.length);
  const start = Math.max(end - ui.window, 0);
  const rows = model.events.slice(start, end);
  const ids = [...new Set(rows.flatMap((e) => [e.agentId, e.otherId].filter(Boolean)))];
  if (rows.some((e) => !e.agentId)) ids.push(null);
  const lanes = model.roster.filter((a) => ids.includes(a.id)).map((a) => a.id);
  for (const id of ids) if (!lanes.includes(id)) lanes.push(id);
  const label = (i) => (model.events[i]?.sequence ? '#' + model.events[i].sequence : stamp(model.events[i]?.at));
  const range = rows.length ? label(start) + ' – ' + label(end - 1) : 'No activity';
  const x = (i) => ((i + 0.5) * 100) / Math.max(ui.window, rows.length);
  const heading = `<div class="view-heading"><div><h1>Timeline</h1><p>${range} · Event order</p></div>
    <div class="group">
      <label class="select"><select id="window" aria-label="Events per page">${[12, 24, 48]
        .map((n) => `<option ${n === ui.window ? 'selected' : ''} value="${n}">${n} events</option>`)
        .join('')}</select>${icon('down', 14)}</label>
      ${tool('older', 'left', 'Earlier events', start === 0 ? 'disabled' : '')}
      ${tool('newer', 'right', 'Later events', end === model.events.length ? 'disabled' : '')}
    </div></div>`;
  if (!rows.length) return heading + '<p class="empty">No activity yet.</p>';
  const axis = rows
    .map((e, i) =>
      i % (ui.window / 6) ? '' : `<span style="left:${(i * 100) / ui.window}%">${clock(e.at)}</span>`,
    )
    .join('');
  const selected = ui.stack.at(-1)?.id;
  const lines = lanes.map((id, y) => {
    const a = model.agents.get(id);
    const cells = rows
      .map((e, i) => {
        if ((e.agentId || null) !== id) return '';
        const dy = e.otherId && lanes.includes(e.otherId) ? lanes.indexOf(e.otherId) - y : 0;
        return `<button class="mark ${selected === e.key ? 'selected' : ''}" style="left:${x(i)}%;--ink:${color(a)}"
          data-event="${esc(e.key)}" aria-label="${esc(e.title)} · ${stamp(e.at)}" title="${stamp(e.at)} · ${esc(e.title)} · ${esc(e.detail)}">
          ${dy ? `<span class="crossing ${dy < 0 ? 'up' : ''}" style="height:${Math.abs(dy) * 58}px"></span>` : ''}
          ${icon(e.category, 14)}</button>`;
      })
      .join('');
    return `<div class="lane"><button class="lane-name" ${a ? `data-agent="${esc(id)}"` : 'disabled'}>${face(a)}<b>${name(model, id)}</b></button>
        <div class="track">${cells}</div></div>`;
  });
  return (
    heading +
    `<div class="lane-scroll"><div class="lanes" style="--steps:${ui.window};min-width:${170 + ui.window * 25}px">
      <div class="lane axis"><span class="lane-name">Agent</span><div class="track">${axis}</div></div>
      ${lines.join('')}</div></div>
    <div class="key">${['tasks', 'work', 'messages', 'impacts', 'team'].map((k) => `<span>${icon(k, 15)}${k}</span>`).join('')}</div>`
  );
}

export function searchResults(model, query) {
  const q = query.trim().toLowerCase();
  const matches = (...args) => args.join(' ').toLowerCase().includes(q);
  const agents = model.roster.filter((a) => matches(a.id, a.name, a.role));
  const tasks = [...model.tasks.values()]
    .toReversed()
    .filter((t) => matches(t.id, t.title, t.description, t.branchId, t.status, t.resolution));
  const events = model.events
    .toReversed()
    .filter((e) =>
      matches(
        e.sequence && '#' + e.sequence,
        e.title,
        e.type,
        e.detail,
        e.body,
        e.changeId,
        e.impactId,
        e.intent && JSON.stringify(e.intent),
      ),
    );
  const group = (title, list) => (list.length ? `<h3>${title} · ${list.length}</h3>${list.join('')}` : '');
  return (
    group(
      'Agents',
      agents.map(
        (a) => `<button data-agent="${esc(a.id)}">${face(a)}<strong>${name(model, a.id)}</strong>
    <small>${esc(a.role)} · ${esc(a.id.slice(0, 8))}</small></button>`,
      ),
    ) +
      group(
        'Tasks',
        tasks.map((t) => `<button data-task="${esc(t.id)}"><span>${esc(t.title)}</span>${taskBadge(t)}</button>`),
      ) +
      (q
        ? group(
            'Events',
            events
              .slice(0, 100)
              .map(
                (e) =>
                  `<button data-event="${esc(e.key)}">${icon(e.category)}<span>${esc(e.title)} · ${esc(e.detail)}</span><small>${clock(e.at)}</small></button>`,
              ),
          )
        : '') || '<p class="empty">No matches. Try an agent, task or event.</p>'
  );
}

export function transport(model, ui) {
  const sequence = ui.journal;
  if (!sequence) {
    const tasks = [...model.tasks.values()];
    return `<div class="totals">
      <span>${icon('team')} ${count(model.roster.length, 'agent')}</span>
      <span>${icon('tasks')} ${tasks.filter((t) => t.status === 'in-progress').length} in progress</span>
      <span>${icon('messages')} ${count(
        tasks.reduce((sum, t) => sum + t.messages.length, 0),
        'message',
      )}</span>
      <button data-action="overview">${esc(ui.history)} ${icon('help', 15)}</button></div>`;
  }
  const current = ui.cursor ?? sequence.length;
  const event = sequence[current - 1];
  const steps = Math.min(104, sequence.length);
  const bars = [];
  for (let i = 0; i < steps; i++) {
    const from = Math.floor((i * sequence.length) / steps);
    const to = Math.floor(((i + 1) * sequence.length) / steps);
    const group = sequence.slice(from, to);
    const actors = new Set(group.map((e) => e.actor?.agentId));
    const impact = group.some((e) => e.type === 'impact_detected');
    bars.push(
      `<i class="${to > current ? 'future' : impact ? 'impulse' : ''}" style="height:${Math.min(26, 4 + 5 * actors.size)}px"></i>`,
    );
  }
  return `<div class="transport">
    <div class="group playback">
      ${tool('previous', 'back', 'Previous event', current <= 1 ? 'disabled' : '')}
      ${tool('play', ui.playing ? 'pause' : 'play', ui.playing ? 'Pause replay' : current === sequence.length ? 'Replay from start' : 'Play events')}
      ${tool('next', 'next', 'Next event', current === sequence.length ? 'disabled' : '')}
      <button data-action="speed" title="Replay speed" class="speed">${ui.speed}×</button>
    </div>
    <div class="scrub">
      <div class="bars" aria-hidden="true">${bars.join('')}</div>
      <input type="range" id="seek" aria-label="Journal event" aria-valuetext="Event ${current} of ${sequence.length} at ${stamp(event.occurredAt)}" min="1" max="${sequence.length}" value="${current}">
      <div class="scrub-labels"><span>${stamp(sequence[0].occurredAt)}</span><span>${stamp(sequence.at(-1).occurredAt)}</span></div>
    </div>
    <button data-action="current" class="position" title="Inspect this event">
      <b>Event ${current} <span>/ ${sequence.length}</span></b>
      <time>${stamp(event.occurredAt)}</time>
    </button>
    ${ui.cursor !== null ? `<button data-action="live" class="btn resume">${ui.example ? 'End' : 'Go live'}</button>` : ''}
  </div>`;
}
