import { avatar, color, icon } from './art.mjs';
import { clock, count, date, esc, name, stamp, tool } from './format.mjs';
import { handoffSteps, statuses } from './model.mjs';

const filters = {
  all: 'All events',
  tasks: 'Tasks',
  messages: 'Messages',
  work: 'Work',
  impacts: 'Impacts',
  team: 'Team',
};
const empty = (text) => `<p class="empty">${esc(text)}</p>`;
const section = (title, contents) => (contents ? `<section><h3>${esc(title)}</h3>${contents}</section>` : '');
const para = (body) => (body ? `<p class="prose">${esc(body)}</p>` : '');
const codes = (values) => values?.map((v) => `<code>${esc(v)}</code>`).join('');
const heading = (title, label) =>
  `<div class="detail-heading"><small>${esc(label)}</small><h2>${esc(title)}</h2></div>`;

export function face(agent) {
  return `<span class="face" style="--ink:${color(agent)}">${avatar(agent)}</span>`;
}

function agentLink(model, id) {
  if (!model.agents.has(id)) return name(model, id);
  return `<button data-agent="${esc(id)}" class="agent-link">${face(model.agents.get(id))}${name(model, id)}</button>`;
}

export function taskBadge(task) {
  return `<span class="status ${esc(task.status)}">${esc(statuses[task.status])}</span>`;
}

function taskLink(model, id) {
  const task = model.tasks.get(id);
  return task
    ? `<button class="related" data-task="${esc(id)}"><span>${esc(task.title)}</span>${icon('right', 15)}</button>`
    : '';
}

function scopeDetails(d) {
  if (!d) return '';
  return (
    section('Branch', d.branchId && codes([d.branchId])) +
    section('Reads', codes(d.readScopes)) +
    section('Writes', codes(d.writeScopes)) +
    section('Changed paths', codes(d.scopes)) +
    section('Contracts', codes(d.contractRefs)) +
    section('Assumptions', codes(d.assumptionIds)) +
    (d.leaseUntil
      ? `<p class="muted">Scope generation ${esc(d.generation)} · Lease until ${stamp(d.leaseUntil)}</p>`
      : '')
  );
}

function eventRow(model, event) {
  const agent = model.agents.get(event.agentId);
  const action =
    event.type === 'impact_acknowledged' || event.type === 'problem_status_changed' ? 'check' : event.category;
  return `<button class="event-row" data-event="${esc(event.key)}">
    ${face(agent)}
    <span class="entry">
      <span class="entry-top"><strong>${name(model, event.agentId)}</strong>
        <time title="${stamp(event.at)}">${clock(event.at)}</time></span>
      <span class="event-kind ${event.category}">${icon(action, 14)}${esc(event.title)}
        ${event.otherId ? `<span class="target">${icon('arrow', 13)}${name(model, event.otherId)}</span>` : ''}
      </span>
      <span class="snippet">${esc(event.detail)}</span>
    </span></button>`;
}

function stream(model, events, limit) {
  const rows = [];
  let day;
  for (const event of events.slice(0, limit)) {
    const group = date(event.at);
    if (day !== group) rows.push(`<h3 class="day">${group}</h3>`);
    day = group;
    rows.push(eventRow(model, event));
  }
  if (events.length > limit)
    rows.push(`<button class="more" data-action="more">Show older events ${icon('down', 15)}</button>`);
  return rows.join('') || empty('No matching events yet.');
}

function impactLink(model, impact) {
  const change = model.changes.get(impact.changeId);
  return `<button data-impact="${esc(impact.impactId)}" class="impact-link">
    <span class="pair">${name(model, change?.agentId)} ${icon('arrow', 15)} ${name(model, impact.targetAgentId)}</span>
    <span class="snippet">${esc(change?.summary ?? model.tasks.get(impact.targetProblemId)?.title)}</span>
    <span class="impact-meta"><b class="status ${esc(impact.status)}">${esc(impact.status)}</b> ${esc(impact.severity)} · ${stamp(impact.detectedAt)}</span>
    </button>`;
}

function handoffs(model, impacts) {
  return [...impacts]
    .sort(
      (a, b) =>
        Number(b.status === 'pending') - Number(a.status === 'pending') ||
        Date.parse(b.detectedAt) - Date.parse(a.detectedAt),
    )
    .map((i) => impactLink(model, i))
    .join('');
}

function activity(model, ui) {
  const pending = [...model.impacts.values()].filter((i) => i.status === 'pending').length;
  const showHandoffs = ui.panel === 'handoffs';
  const events = model.events.toReversed().filter((e) => ui.filter === 'all' || e.category === ui.filter);
  return `<div class="activity-head">
    <div class="tabs">
      <button data-action="activity" aria-pressed="${!showHandoffs}">Activity</button>
      <button data-action="handoffs" aria-pressed="${showHandoffs}">Handoffs${pending ? `<b>${pending}</b>` : ''}</button>
    </div>
    ${
      showHandoffs
        ? ''
        : `<label class="filter ${ui.filter !== 'all' ? 'filtered' : ''}" title="Filter activity">
      ${icon('filter')}<select id="filter" aria-label="Filter activity">${Object.entries(filters)
        .map(
          ([key, caption]) => `<option value="${key}" ${ui.filter === key ? 'selected' : ''}>${caption}</option>`,
        )
        .join('')}</select></label>`
    }
    </div>
    <div class="side-scroll">
      ${!showHandoffs && ui.filter !== 'all' ? `<button data-action="clear" class="filter-tag">${filters[ui.filter]} ${icon('close', 13)}</button>` : ''}
      ${
        showHandoffs
          ? `<div class="handoffs">${ui.history !== 'Event journal' ? '<p class="muted">Impacts seen while this view is connected. Earlier handoffs require the journal.</p>' : ''}
            ${handoffs(model, model.impacts.values()) || empty('No recorded handoffs in this view.')}</div>`
          : stream(model, events, ui.limit)
      }
    </div>`;
}

function channel(model, task) {
  if (!task?.messages.length) return '';
  return section(
    'Task channel · ' + task.messages.length,
    task.messages
      .map(
        (m) =>
          `<article class="message">${agentLink(model, m.agentId)}<time>${stamp(m.timestamp)}</time>${para(m.content)}</article>`,
      )
      .join(''),
  );
}

function taskDetail(model, task) {
  const intents = [...model.intents.values()].filter((i) => i.problemId === task.id);
  return `${taskBadge(task)}<h2>${esc(task.title)}</h2>
    ${task.assignedTo ? agentLink(model, task.assignedTo) : 'Unassigned'}
    ${para(task.description)}
    ${section('Waiting on', task.blockers.map((id) => taskLink(model, id) || codes([id])).join(''))}
    ${section('Parent task', taskLink(model, task.parentId))}
    ${section('Resolution', para(task.resolution))}
    ${task.output ? `<details data-section="output"><summary>Recorded output</summary><pre>${esc(JSON.stringify(task.output, null, 2))}</pre></details>` : ''}
    ${section('Handoffs', handoffs(model, task.impacts))}
    ${channel(model, task)}
    ${intents.map((i) => `<details data-section="${esc(i.intentId)}"><summary>Work scope · ${name(model, i.agentId)}</summary>${scopeDetails(i)}</details>`).join('')}
    ${!intents.length ? section('Branch', task.branchId && codes([task.branchId])) : ''}
    ${section('Task ID', codes([task.id]))}
    <p class="muted">Opened ${stamp(task.createdAt)} by ${name(model, task.createdBy)}<br>Updated ${stamp(task.updatedAt)}</p>`;
}

function agentDetail(model, agent, ui) {
  const events = model.events.toReversed().filter((e) => e.agentId === agent.id || e.otherId === agent.id);
  const tasks = agent.tasks.map((t) => taskLink(model, t.id)).join('');
  return `<div class="who">${face(agent)}${heading(agent.name, agent.role)}</div>
    ${codes([agent.id])}
    ${section('Pending handoffs', handoffs(model, agent.incoming))}
    ${section('In progress', tasks || para('No current assignment.'))}
    ${section('Activity', stream(model, events, ui.limit))}`;
}

function impactDetail(model, impact, ui) {
  const change = model.changes.get(impact.changeId);
  const task = model.tasks.get(impact.targetProblemId);
  const match = model.events.find(
    ({ intent }) =>
      intent &&
      intent.agentId === impact.targetAgentId &&
      intent.problemId === impact.targetProblemId &&
      intent.generation === impact.targetIntentGeneration,
  )?.intent;
  const reasonLabels = { scope: 'Path', contractRef: 'Contract', assumptionId: 'Assumption' };
  const steps = ui.journal ? handoffSteps(model.events, impact) : [];
  const flow = steps
    .map(
      (e) => `<button data-seek="${Number(e.sequence)}" class="step">
    <span>${icon(e.type === 'impact_acknowledged' ? 'check' : e.category, 15)}
      ${e.type === 'message_posted' ? name(model, e.agentId) : esc(e.title)}
      <time>${clock(e.at)}</time></span>
    ${e.type === 'message_posted' ? para(e.detail) : ''}
    </button>`,
    )
    .join('');
  const matches =
    impact.matchingReasons?.map(
      (reason) =>
        `<code>${esc(reasonLabels[reason.kind] ?? reason.kind)} · ${esc(reason.source)}${reason.source !== reason.target ? ' → ' + esc(reason.target) : ''}</code>`,
    ) ?? [];
  return `<div class="pair">${change ? agentLink(model, change.agentId) : 'Unknown source'} ${icon('arrow', 16)} ${agentLink(model, impact.targetAgentId)}</div>
    ${heading(impact.severity === 'blocking' ? 'Blocking impact' : 'Advisory impact', stamp(impact.detectedAt))}
    ${para(change?.summary ?? 'The source change predates this view.')}
    ${section('Affected task · ' + statuses[task?.status], taskLink(model, impact.targetProblemId))}
    ${section('Why it matched', matches.length > 2 ? matches[0] + `<details data-section="matches"><summary>${matches.length - 1} more matches</summary>${matches.slice(1).join('')}</details>` : matches.join(''))}
    ${match ? `<details data-section="target"><summary>Matched scope · ${name(model, match.agentId)}</summary>${scopeDetails(match)}</details>` : ''}
    ${section('Handoff timeline', flow && `<p class="muted">Includes task channel messages while pending. Select a step to revisit it.</p>${flow}`)}
    ${section(
      'Acknowledgment',
      impact.status === 'pending'
        ? '<span class="status pending">Pending</span>'
        : `<b class="status acknowledged">${impact.disposition === 'not_applicable' ? 'Not applicable' : 'Accepted'}</b>
      <time>${stamp(impact.acknowledgedAt)}</time>${para(impact.note)}`,
    )}
    ${task?.messages.length ? `<details data-section="channel"><summary>Full task channel (${task.messages.length})</summary>${channel(model, task)}</details>` : ''}
    <details data-section="records"><summary>Change and impact records</summary>${codes([impact.changeId, impact.impactId])}${scopeDetails(change)}</details>`;
}

function eventDetail(model, event, ui) {
  const impact = model.impacts.get(event.impactId);
  const change = model.changes.get(event.changeId);
  return `${heading(event.title, stamp(event.at) + (event.sequence ? ' · #' + event.sequence : ''))}
    ${event.agentId ? agentLink(model, event.agentId) : ''}
    ${para(event.detail)}${para(event.body)}
    ${ui.journal && event.sequence ? `<button class="btn replay-at" data-seek="${Number(event.sequence)}">${icon('clock', 16)}View at this event</button>` : ''}
    ${impact ? section('Handoff', impactLink(model, impact)) : ''}
    ${event.taskId ? section('Task', taskLink(model, event.taskId)) : ''}
    ${
      change
        ? section(
            'Affected tasks',
            handoffs(
              model,
              [...model.impacts.values()].filter((i) => i.changeId === change.changeId),
            ),
          )
        : ''
    }
    ${scopeDetails(change || event.intent)}
    ${section('Record', codes([event.type, event.key]))}`;
}

function overview(model, ui) {
  const tasks = [...model.tasks.values()];
  return `${heading(model.workspace.name, 'Workspace')}
    ${para(model.workspace.description)}
    ${codes([model.workspace.id])}
    ${section(
      'Source',
      para(
        ui.history === 'Event journal'
          ? 'Ordered Hub journal. Replay shows the saved state through the selected event.'
          : 'Snapshot with live updates. Earlier task transitions and handoffs may be missing.',
      ),
    )}
    ${section(
      'Work',
      Object.entries(statuses)
        .map(
          ([key, label]) =>
            `<div class="fact">${label}<b>${tasks.filter((t) => t.status === key).length}</b></div>`,
        )
        .join(''),
    )}
    ${section(
      count(model.roster.length, 'agent'),
      model.roster
        .map((a) => `<div class="fact">${agentLink(model, a.id)}<span>${esc(a.role)}</span></div>`)
        .join(''),
    )}`;
}

export function sidebar(model, ui) {
  const item = ui.stack.at(-1);
  if (!item) return activity(model, ui);
  const { kind, id } = item;
  let content;
  if (kind === 'task' && model.tasks.has(id)) content = taskDetail(model, model.tasks.get(id));
  if (kind === 'agent' && model.agents.has(id)) content = agentDetail(model, model.agents.get(id), ui);
  if (kind === 'impact' && model.impacts.has(id)) content = impactDetail(model, model.impacts.get(id), ui);
  if (kind === 'overview') content = overview(model, ui);
  if (kind === 'event') {
    const event = model.events.find((e) => e.key === id);
    if (event) content = eventDetail(model, event, ui);
  }
  return `<div class="activity-head inspector">
    <button data-action="return">${icon('left', 16)}${ui.stack.length > 1 ? 'Back' : ui.panel === 'handoffs' ? 'Handoffs' : 'Activity'}</button>
    ${tool('dismiss', 'close', 'Close details')}</div>
    <div class="side-scroll detail">${content || empty('This record is outside the selected history.')}</div>`;
}

export function focusFor(model, item) {
  if (!item) return [];
  const { kind, id } = item;
  if (kind === 'agent') return [id];
  if (kind === 'task') return [model.tasks.get(id)?.assignedTo].filter(Boolean);
  if (kind === 'impact') {
    const impact = model.impacts.get(id);
    return [model.changes.get(impact?.changeId)?.agentId, impact?.targetAgentId].filter(Boolean);
  }
  const event = model.events.find((e) => e.key === id);
  return [event?.agentId, event?.otherId].filter(Boolean);
}
