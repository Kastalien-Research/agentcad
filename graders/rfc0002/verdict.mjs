const required = {
  A1: ['build', 'normalTests', 'filesystem', 'celldSetup', 'readiness', 'liveSetup'],
  A2: ['projection'],
  A3: ['recovery', 'gapRecipient'],
  A4: ['partial'],
  A5: ['live'],
};

// A report can only be green if every named check ran and passed.
// Failure outranks an unavailable prerequisite when both occur in one gate.
export function gateVerdicts(checks) {
  return Object.fromEntries(Object.entries(required).map(([gate, names]) => {
    const states = names.map(name => checks[name]?.status ?? 'unrun');
    const verdict = states.every(value => value === 'pass') ? 'pass'
      : states.includes('fail') ? 'fail' : states.includes('blocked') ? 'blocked' : 'unrun';
    return [gate, { verdict, checks: names }];
  }));
}

export function releasePassed(checks) {
  return ['revision', 'freshRuns'].every(name => checks[name]?.status === 'pass')
    && Object.values(gateVerdicts(checks)).every(gate => gate.verdict === 'pass');
}

export function checkFreshRuns(partial, live, gap) {
  const runs = [...partial.runs, live, gap];
  if (runs.length < 4 || runs.some(({ workspaceId, runId }) =>
    typeof workspaceId !== 'string' || !workspaceId || typeof runId !== 'string' || !runId)) {
    throw new Error('A3, A4 and A5 must identify their independently captured runs and workspaces');
  }
  for (const key of ['workspaceId', 'runId']) {
    if (new Set(runs.map(run => run[key])).size !== runs.length) {
      throw new Error('A3, A4 and A5 must use separate ' + key + ' values');
    }
  }
}
