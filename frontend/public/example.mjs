// Optional offline walkthrough based on examples/payment-handoff. These
// fictional events exist only in this tab and are never posted to a Hub.
export function example() {
  const workspace = {
    id: 'example',
    name: 'Payment handoff',
    description: 'Illustrative data · local example only',
  };
  const names = ['Schema', 'Adapter', 'Checkout', 'Docs', 'Tests'];
  const titles = [
    'Define payment identifiers',
    'Update the API adapter',
    'Connect the checkout form',
    'Document the new contract',
    'Verify invalid identifiers',
  ];
  const contract = 'paymentMethodId';
  const rows = [];
  const at = () => new Date(Date.UTC(2026, 8, 10, 15, 0, rows.length * 25)).toISOString();
  const emit = (type, i, data) => {
    const sequence = rows.length + 1;
    rows.push({
      type,
      occurredAt: at(),
      data,
      sequence,
      eventId: 'example:' + sequence,
      workspaceId: workspace.id,
      actor: { agentId: names[i] },
    });
  };
  const agents = names.map((name, i) => {
    const member = {
      agentId: name,
      name: name + ' agent',
      role: i ? 'contributor' : 'coordinator',
      joinedAt: at(),
    };
    if (i) emit('workspace_joined', i, { member });
    else emit('workspace_created', i, { workspace, creator: member });
    return member;
  });
  names.forEach((name, i) => {
    const problemId = 'task-' + i;
    emit('problem_created', 0, {
      problem: {
        id: problemId,
        createdBy: names[0],
        title: titles[i],
        createdAt: at(),
        updatedAt: at(),
        status: 'open',
      },
    });
    emit('problem_claimed', i, {
      problemId,
      assignedTo: name,
      branchId: 'feature/' + name.toLowerCase(),
      status: 'in-progress',
      updatedAt: at(),
    });
    emit('work_intent_declared', i, {
      intent: {
        problemId,
        agentId: name,
        intentId: 'scope-' + i,
        generation: 1,
        writeScopes: [name.toLowerCase() + '/'],
        contractRefs: i < 2 ? [contract] : [],
      },
    });
  });
  function message(i, task, content) {
    emit('message_posted', i, {
      problemId: 'task-' + task,
      message: { agentId: names[i], content, timestamp: at(), id: 'message-' + rows.length },
    });
  }
  message(2, 1, 'Checkout now forwards payment IDs without converting them to numbers.');
  emit('work_change_recorded', 0, {
    change: {
      agentId: names[0],
      changeId: 'change-1',
      summary: 'Payment IDs now use UUIDv7 strings instead of integers.',
      scopes: ['schema/'],
      contractRefs: [contract],
    },
  });
  emit('impact_detected', 0, {
    impact: {
      impactId: 'impact-1',
      changeId: 'change-1',
      targetAgentId: names[1],
      targetProblemId: 'task-1',
      targetIntentGeneration: 1,
      matchingReasons: [{ kind: 'contractRef', source: contract, target: contract }],
      status: 'pending',
      severity: 'blocking',
      detectedAt: at(),
    },
  });
  message(0, 1, 'Can the adapter accept the new string IDs?');
  message(1, 1, 'The adapter accepts strings now. I kept the existing error response for invalid IDs.');
  emit('impact_acknowledged', 1, {
    impactId: 'impact-1',
    acknowledgedAt: at(),
    disposition: 'accepted',
    note: 'Adapter updated to pass UUID strings through unchanged.',
  });
  message(4, 4, 'The invalid ID test now covers legacy numeric inputs.');
  message(3, 3, 'Updated the example payloads and migration notes.');
  return { snapshot: { workspace, agents }, journal: rows };
}
