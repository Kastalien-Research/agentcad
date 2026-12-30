// Pure functions shared by the offline report and node tests.
export function measure(rows, view) {
  const n = rows.length;
  const successes = rows.reduce((s, r) => s + r.scores.reward, 0);
  const spent = rows.reduce((s, r) => s + r.costs[view], 0);
  const milliseconds = rows.map(r => r.ms).sort((a, b) => a - b);
  const seconds = n && (milliseconds[Math.floor(n / 2)] + milliseconds[Math.floor((n - 1) / 2)]) / 2000;
  return { n, successes, spent, seconds, attempt: n ? spent / n : null,
    rate: n ? successes / n : null, cost: successes ? spent / successes : null };
}

export function contrast(rows, view) {
  const [u, g] = ["unaided", "perfect"].map(a => measure(rows.filter(r => a === r.arm), view));
  const budget = u.cost === null || !g.n ? null : g.rate * u.cost - g.attempt;
  return { u, g, budget };
}

export function cycle(policy, p) {
  const { quiet, event, q, r } = policy;
  const cost = quiet * (1 - p) + event * p;
  const success = q * (1 - p) + r * p;
  return { cost, success, k: success > 0 ? cost / success : null };
}

// Translate an event-level budget to the most one can spend on every
// ordinary assignment, including cycles without a correction. The two
// policies share the ordinary cost. Charge the initial backfill separately.
export function captureLimit(observed, p, ordinary, setup, horizon) {
  const policy = arm => ({ quiet: ordinary, event: ordinary + arm.attempt, q: 1, r: arm.rate });
  const a = cycle(policy(observed.u), p);
  const b = cycle(policy(observed.g), p);
  if (a.k === null || !b.success) return null;
  return (b.success * a.k - b.cost - setup / horizon) / 8;
}

// K_a = K_b after cross multiplication. Reject roots with zero success.
export function crossings(a, b) {
  function product(x, y) {
    const u = x.event - x.quiet, v = y.r - y.q;
    return [u * v, x.quiet * v + y.q * u, x.quiet * y.q];
  }
  const right = product(b, a);
  const [A, B, C] = product(a, b).map((v, i) => v - right[i]);
  const eps = 1e-12;
  const roots = [];
  if (Math.abs(A) < eps) {
    if (Math.abs(B) > eps) roots.push(-C / B);
    else if (Math.abs(C) < eps && [a, b].every(v => v.r > 0 || v.q > 0)) return { coincident: true, roots };
  } else {
    const d = B * B - 4 * A * C;
    if (d >= -eps) {
      const x = -.5 * (B + (B < 0 ? -1 : 1) * Math.sqrt(Math.max(0, d)));
      roots.push(x / A);
      if (x !== 0) roots.push(C / x);
    }
  }
  return { coincident: false, roots: roots.filter(p => p >= -eps && p <= 1 + eps)
    .map(p => Math.max(0, Math.min(1, p))).sort((x, y) => x - y)
    .filter((p, i, arr) => (!i || p - arr[i - 1] > eps) && cycle(a, p).k !== null && cycle(b, p).k !== null) };
}

export function decision(a, b, p, minimum) {
  const A = cycle(a, p), B = cycle(b, p);
  const left = A.k !== null && a.r >= minimum;
  const right = B.k !== null && b.r >= minimum;
  if (!left && !right) return "Neither meets the requirement";
  if (!left) return "Only guided qualifies";
  if (!right) return "Only unaided qualifies";
  if (Math.abs(A.k - B.k) < 1e-10 && a.r === b.r) return "Tied";
  if (A.k <= B.k && a.r >= b.r) return "Unaided preferred";
  if (B.k <= A.k && b.r >= a.r) return "Guided preferred";
  return "Cost and reliability disagree";
}

// Treat all counterfactuals and client observations on one project as a
// single bounded observation. This pointwise pilot bound is deliberately wide.
export function projectInterval(rows, alpha = .05) {
  const seeds = [...new Set(rows.map(r => r.seed))].sort((a, b) => a - b);
  const rates = seeds.map(seed => {
    const subset = rows.filter(r => r.seed === seed);
    return subset.reduce((sum, r) => sum + r.scores.reward, 0) / subset.length;
  });
  const n = seeds.length;
  if (!n) return { n, rates, low: null, high: null };
  const mean = rates.reduce((a, b) => a + b, 0) / n;
  const e = Math.sqrt(Math.log(2 / alpha) / (2 * n));
  return { n, rates, low: Math.max(0, mean - e), high: Math.min(1, mean + e) };
}
