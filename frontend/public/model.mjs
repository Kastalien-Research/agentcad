// Project only what the observer can substantiate. Journal mode folds a
// prefix in sequence order. Snapshot mode has no earlier states to replay.
export const statuses = { open: 'Open', 'in-progress': 'In progress', resolved: 'Resolved', closed: 'Closed' };

export function appendPage(journal, page, workspaceId) {
  if (
    !Array.isArray(page) ||
    !page.length ||
    page.some(
      (entry, i) =>
        entry.workspaceId !== workspaceId ||
        entry.sequence !== journal.length + i + 1 ||
        !entry.data ||
        !Number.isFinite(Date.parse(entry.occurredAt)),
    )
  ) {
    throw new Error('Incomplete journal');
  }
  journal.push(...page);
}

// The Hub can rebroadcast a command receipt. Hints are used only for live
// coordination records absent from older snapshots, never as journal pages.
export function observe(hints, event, workspaceId) {
  if (event.source !== 'hub' || event.workspaceId !== workspaceId) return false;
  const data = event.data;
  if (
    data?.eventId &&
    /^(work_intent_declared|work_change_recorded|impact_detected|impact_acknowledged)$/.test(event.type)
  ) {
    if (hints.has(data.eventId)) return false;
    const occurredAt =
      data.intent?.updatedAt ??
      data.change?.recordedAt ??
      data.impact?.detectedAt ??
      data.acknowledgedAt ??
      event.timestamp;
    hints.set(data.eventId, { ...event, eventId: data.eventId, sequence: data.sequence, occurredAt });
    if (hints.size > 1000) hints.delete(hints.keys().next().value);
  }
  return true;
}

function milestones(snapshot, hints) {
  const rows = [];
  function add(type, occurredAt, data, agentId, key) {
    if (occurredAt) rows.push({ type, occurredAt, data, actor: { agentId }, eventId: type + ':' + key });
  }
  for (const member of snapshot.agents) {
    add('workspace_joined', member.joinedAt, { member }, member.agentId, member.agentId);
  }
  for (const problem of snapshot.problems) {
    add('problem_created', problem.createdAt, { problem }, problem.createdBy, problem.id);
    if (problem.status !== 'open' || problem.updatedAt !== problem.createdAt) {
      // A snapshot contains the current assignee, but has no record of who
      // performed the last transition. Keep it on the Hub lane.
      add('task_snapshot', problem.updatedAt, { problemId: problem.id, status: problem.status }, null, problem.id);
    }
  }
  for (const channel of snapshot.channels) {
    for (const message of channel.messages) {
      add(
        'message_posted',
        message.timestamp,
        { problemId: channel.problemId, message },
        message.agentId,
        message.id,
      );
    }
  }
  for (const proposal of snapshot.proposals ?? []) {
    add('proposal_created', proposal.createdAt, { proposal }, proposal.createdBy, proposal.id);
    for (const review of proposal.reviews ?? []) {
      add('proposal_reviewed', review.createdAt, { proposal, review }, review.reviewerId, review.id);
    }
    if (proposal.status === 'merged') add('proposal_merged', proposal.updatedAt, { proposal }, null, proposal.id);
  }
  for (const marker of snapshot.consensus ?? []) {
    add('consensus_marked', marker.createdAt, { marker }, null, marker.id);
  }
  rows.push(...hints);
  return rows.sort(
    (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.sequence ?? 0) - (b.sequence ?? 0),
  );
}

export function project(snapshot, journal = null, hints = []) {
  const identities = new Map(snapshot.agents.map((a) => [a.agentId, a]));
  const names = new Map();
  for (const { name } of identities.values()) names.set(name, (names.get(name) ?? 0) + 1);
  const agents = new Map();
  const tasks = new Map();
  const changes = new Map();
  const impacts = new Map();
  const intents = new Map();
  const events = [];
  const rows = journal ?? milestones(snapshot, hints);

  function register(member) {
    const id = member.agentId;
    if (agents.has(id)) return;
    const name = identities.get(id)?.name;
    const ordinal = agents.size + 1;
    const number = String(ordinal).padStart(2, '0');
    const label = !name || name === id ? 'Agent ' + number : names.get(name) > 1 ? name + ' · ' + number : name;
    agents.set(id, {
      id,
      ordinal,
      name: label,
      role: member.role,
      joinedAt: member.joinedAt,
      tasks: [],
      incoming: [],
      last: null,
    });
  }
  // Keep colours and display labels stable across refreshes and seeks.
  if (!journal) snapshot.agents.forEach(register);

  for (const row of rows) {
    const { data: d, type, occurredAt: at, sequence } = row;
    const agentId = row.actor?.agentId ?? d.change?.agentId ?? d.intent?.agentId;
    const taskId = d.problemId ?? d.problem?.id ?? d.intent?.problemId ?? d.proposal?.problemId;
    const event = {
      key: row.eventId,
      at,
      sequence,
      type,
      agentId,
      taskId,
      category: 'tasks',
      title: '',
      detail: '',
    };
    const task = tasks.get(taskId);
    switch (type) {
      case 'workspace_created':
      case 'workspace_joined': {
        const member = d.member ?? d.creator;
        register(member);
        event.category = 'team';
        event.title = d.creator ? 'Created workspace' : 'Joined workspace';
        event.detail = snapshot.workspace.name;
        break;
      }
      case 'problem_created':
        tasks.set(taskId, { ...d.problem, messages: [], impacts: [] });
        event.title = 'Opened task';
        break;
      case 'problem_claimed':
        Object.assign(task, {
          assignedTo: d.assignedTo,
          branchId: d.branchId,
          status: d.status,
          updatedAt: d.updatedAt,
        });
        event.title = 'Claimed task';
        break;
      case 'problem_status_changed':
        for (const field of ['status', 'updatedAt', 'resolution', 'output']) {
          if (d[field] !== undefined) task[field] = d[field];
        }
        event.title =
          d.status === 'resolved' ? 'Resolved task' : d.status === 'closed' ? 'Closed task' : 'Updated task';
        event.body = d.resolution;
        break;
      case 'task_snapshot':
        event.title = statuses[d.status] ?? 'Task updated';
        event.body = task?.resolution;
        break;
      case 'work_intent_declared':
        intents.set(d.intent.intentId, d.intent);
        event.category = 'work';
        event.title = d.intent.generation > 1 ? 'Updated scope' : 'Declared scope';
        event.intent = d.intent;
        break;
      case 'message_posted':
        task?.messages.push(d.message);
        event.category = 'messages';
        event.title = 'Posted message';
        event.detail = d.message.content;
        break;
      case 'work_change_recorded':
        changes.set(d.change.changeId, d.change);
        event.category = 'work';
        event.title = 'Reported change';
        event.changeId = d.change.changeId;
        event.detail = d.change.summary;
        break;
      case 'impact_detected':
      case 'impact_acknowledged': {
        const incoming = type === 'impact_detected';
        const impactId = d.impactId ?? d.impact.impactId;
        if (incoming) impacts.set(impactId, { ...d.impact });
        const impact = impacts.get(impactId);
        if (!incoming && impact) Object.assign(impact, { ...d, status: 'acknowledged' });
        const source = changes.get(impact?.changeId)?.agentId;
        event.category = 'impacts';
        event.impactId = impactId;
        event.taskId = impact?.targetProblemId;
        event.agentId = incoming ? (source ?? agentId) : (impact?.targetAgentId ?? agentId);
        event.otherId = incoming ? impact?.targetAgentId : source;
        event.title = incoming
          ? impact.severity === 'blocking'
            ? 'Blocking impact'
            : 'Advisory impact'
          : 'Acknowledged impact';
        event.detail = incoming ? changes.get(impact.changeId)?.summary : d.note;
        break;
      }
      case 'proposal_created':
      case 'proposal_reviewed':
      case 'proposal_merged':
        event.category = 'work';
        event.title = d.review
          ? 'Reviewed proposal'
          : type === 'proposal_merged'
            ? 'Merged proposal'
            : 'Proposed change';
        event.detail = d.proposal.title;
        event.body = d.review ? d.review.verdict + ' · ' + d.review.reasoning : d.proposal.description;
        break;
      case 'consensus_marked':
        event.category = 'team';
        event.title = 'Marked consensus';
        event.detail = d.marker.name;
        event.body = d.marker.description;
        break;
      default:
        event.category = 'team';
        event.title = type.replaceAll('_', ' ');
    }
    event.detail ||= tasks.get(event.taskId)?.title || event.impactId || '';
    const agent = agents.get(event.agentId);
    if (agent) agent.last = event;
    events.push(event);
  }

  for (const task of tasks.values()) {
    if (task.status === 'in-progress') agents.get(task.assignedTo)?.tasks.push(task);
    task.blockers = (task.dependsOn ?? []).filter((id) => !['closed', 'resolved'].includes(tasks.get(id)?.status));
  }
  for (const impact of impacts.values()) {
    tasks.get(impact.targetProblemId)?.impacts.push(impact);
    if (impact.status === 'pending') agents.get(impact.targetAgentId)?.incoming.push(impact);
  }
  const roster = [...agents.values()];
  const current = roster.filter((a) => a.tasks.length || a.incoming.length);
  return { workspace: snapshot.workspace, events, agents, tasks, changes, impacts, intents, roster, current };
}

// One write can affect several people. Preserve all the directions in a
// burst, including messages interleaved with a change and its impacts.
export function newActivity(previous, events) {
  const known = new Map(previous.map((event) => [event.key, event.at]));
  return events.filter((event) => known.get(event.key) !== event.at).map((event) => [event.agentId, event.otherId]);
}

// A task can have several impacts in flight. This bounds the conversation
// by time and channel, without claiming any particular message is a reply.
export function handoffSteps(events, impact) {
  const report = events.find((e) => e.changeId === impact.changeId);
  const detection = events.findIndex((e) => e.impactId === impact.impactId && e.type === 'impact_detected');
  const response = events.findIndex((e) => e.impactId === impact.impactId && e.type === 'impact_acknowledged');
  if (detection < 0) return [];
  const messages = events
    .slice(detection + 1, response < 0 ? undefined : response)
    .filter((e) => e.type === 'message_posted' && e.taskId === impact.targetProblemId);
  return [report, events[detection], ...messages, events[response]].filter(Boolean);
}

export function mapAgents(model, scope, focus = []) {
  const { roster, current } = model;
  if (scope === 'all') return roster;
  const recent = [...roster].sort(
    (a, b) => Date.parse(b.last?.at ?? b.joinedAt) - Date.parse(a.last?.at ?? a.joinedAt),
  );
  const last = model.events.at(-1);
  const latest = [last?.agentId, last?.otherId].map((id) => model.agents.get(id)).filter(Boolean);
  const overview = new Set([...current, ...latest]);
  const base =
    scope === 'work'
      ? current
      : scope === 'recent'
        ? recent.slice(0, 6)
        : [...new Set([...overview, ...recent])].slice(0, Math.max(5, overview.size));
  const selected = new Set([...base.map((a) => a.id), ...focus]);
  return roster.filter((a) => selected.has(a.id));
}
