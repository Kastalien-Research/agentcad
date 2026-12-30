// build.py inlines the pure functions from economics.mjs before this script.
const byId = id => document.getElementById(id);
const set = (id, text) => { byId(id).textContent = text; };
const html = (id, fragment) => { byId(id).innerHTML = fragment; };
const esc = s => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const data = JSON.parse(byId("receipts").textContent);
const { rows, summary, graphs, pilot, rates } = data;
const prepared = summary.status === "prepared";
const label = { codex: "Codex", claude: "Claude Code", pooled: "Both clients" };
const names = { importer: "Importer", ledger: "Ledger", holds: "Hold", credit: "Credit" };
const viewName = () => byId("view").value;
const usd = (n, digits = 3) => n == null ? "—" : (n < 0 ? "−" : "") + "$" + Math.abs(n).toFixed(digits);
const pct = n => n == null ? "—" : (100 * n).toFixed(1).replace(/\.0$/, "") + "%";
const int = n => n == null ? "—" : n.toLocaleString("en-US");
const amount = id => Math.max(0, Math.min(Number(byId(id).max) || 9999, Number(byId(id).value) || 0));
const table = (headings, lines) => "<table><thead><tr>" + headings.map(v => "<th>" + esc(v) + "</th>").join("") +
  "</tr></thead><tbody>" + lines.map(line => "<tr>" + line.map(v => "<td>" + esc(v) + "</td>").join("") +
  "</tr>").join("") + "</tbody></table>";
let client = "pooled";
const filtered = () => rows.filter(r => client === "pooled" || r.client === client);
const atDepth = depth => contrast(filtered().filter(r => r.depth === depth), viewName());

function cover() {
  if (prepared) return preparedCover();
  const overall = summary.regimes.filter(r => r.client === "pooled");
  const benefit = overall.filter(r => Object.values(r.views).every(v => v.opportunity));
  const oneDepth = benefit.length === 1 ? benefit[0] : null;
  const observed = oneDepth?.views.observed;
  const costOnly = observed?.cheaper && observed.unaided.r === observed.perfect.r;
  const other = overall.find(r => r !== oneDepth);
  const otherCost = other?.views.observed;
  const otherLoss = otherCost?.budget < 0 && otherCost.unaided.r === otherCost.perfect.r;
  const status = {
    instrumentation: ["Instrumentation check", "The first block is for checking usage and isolation. The remaining pairs are needed for a comparison."],
    opportunity: costOnly
      ? ["The list saved " + pct(observed.budget / observed.unaided.k) + " at " + oneDepth.depth * 8 + " records",
        "At observed rates, that leaves " + usd(observed.budget, 6) + " per repair to pay for the list. " +
        (otherLoss ? "At " + other.depth * 8 + " records, guided repair cost " +
          pct(-otherCost.budget / otherCost.unaided.k) + " more even with a free list." :
          "The two methods restored equal shares of these projects.")]
      : ["Measure map costs next", "A perfect list helped on cost per success or reliability. Its value still has to cover acquisition and upkeep."],
    unresolved: ["The signal is unresolved", "Some assumptions about cache reuse change the result or a history has no verified restores. No expansion is justified by this comparison alone."],
    stop: ["Pause before building a map", "Neither history showed cheaper complete restorations or more successes from perfect guidance. Investigate discovery effort before expanding."],
  }[summary.status];
  set("sample", summary.sessions + " native sessions · " + new Set(rows.map(r => r.seed)).size + " projects · Feasibility study");
  set("label", (summary.sessions === 64 ? "Full sample" : "Checkpoint") + " / " + summary.hits + " of " + summary.sessions + " restored");
  set("outcome", status[0]);
  set("meaning", status[1]);
}

function history() {
  if (prepared) return pilotBars();
  const groups = [1, 30].map(atDepth);
  const maximum = Math.max(.001, ...groups.flatMap(c => [c.u.cost, c.g.cost]));
  function bar(m, title) {
    const width = m.cost == null ? 0 : m.cost * 100 / maximum;
    return '<div class="barline ' + (title === "Guided" ? "guided" : "") + '"><span>' + title +
      '</span><div class="track"><div style="width:' + width + '%"></div></div><strong>' + usd(m.cost, 5) +
      '</strong><small>' + m.successes + '/' + m.n + ' restored<br>' + m.seconds.toFixed(1) + 's median</small></div>';
  }
  const notes = {
    observed: "Client-reported usage at frozen rates. Where creation is unknown, uncached tokens use the base rate.",
    cold_start: "First-request cache reads are repriced as short writes. Later discounts remain in place.",
    all_writes: "Stress test. All reads and base inputs are priced as short writes. Identified extended writes keep their rate.",
  };
  set("costnote", notes[viewName()] + " A dash means no successful restores.");
  html("bars", groups.map(({ u, g, budget }, i) =>
    '<div class="history"><div><h3>' + (i ? "30 books" : "1 book") + '</h3><small>' + (i ? 240 : 8) + ' records</small></div>' +
    '<div class="bars">' + bar(u, "Unaided") + bar(g, "Guided") + '</div><div class="meter ' +
    (budget >= 0 ? "positive" : "negative") + '"><small>Map budget</small>' + usd(budget, 6) +
    '<small>per attempt</small></div></div>').join(""));
  byId("uncertainty").hidden = false;
  const lines = [1, 30].flatMap(depth => ["unaided", "perfect"].map(arm => {
    const trials = filtered().filter(r => r.depth === depth && r.arm === arm);
    const { n, rates: fractions, low, high } = projectInterval(trials);
    return [depth, arm, n, fractions.map(pct).join(" · "), pct(low) + " – " + pct(high)];
  }));
  html("blocks", table(["Books", "Arm", "Projects", "Success per project", "95% interval"], lines));
  if (summary.sessions !== 64) return;
  byId("influence").hidden = false;
  const changes = [];
  const budgets = [1, 30].flatMap(depth => {
    const sample = filtered().filter(r => r.depth === depth);
    const base = contrast(sample, viewName()).budget;
    return [...new Set(sample.map(r => r.seed))].sort((a, b) => a - b).map(seed => {
      const project = sample.filter(r => r.seed === seed);
      const group = contrast(project, viewName());
      const remainder = contrast(sample.filter(r => r.seed !== seed), viewName());
      if (base * remainder.budget < 0) {
        changes.push("Omitting project " + seed + " reverses the comparison at " + depth * 8 + " records.");
      }
      return [depth, seed, project[0].explicit ? "Explicit" : "Indirect", group.u.n,
        usd(group.u.cost, 5), usd(group.g.cost, 5), usd(group.budget, 6), usd(remainder.budget, 6)];
    });
  });
  html("byProject", table(["Books", "Project", "Supplier", "Pairs", "Unaided", "Guided", "Budget", "Without project"], budgets));
  set("sensitivity", changes.join(" "));
}

function choosePair() {
  const pairs = prepared ? planned() : filtered().filter(r => r.position === 1);
  const previous = Number(byId("pair").value);
  byId("pair").replaceChildren(...pairs.map(r => new Option(
    "#" + r.pair + " · " + label[r.client] + " · " + r.seed + " · " + r.depth + (r.depth === 1 ? " book · " : " books · ") + r.event, r.pair)));
  if (pairs.some(r => r.pair === previous)) byId("pair").value = previous;
}

function inspect() {
  const pair = Number(byId("pair").value);
  const p = prepared ? planned().find(row => row.pair === pair) : null;
  const [u, g] = prepared ? [{ ...p, ...data.outcomes[p.task].oracle }, data.outcomes[p.task].nop]
    : ["unaided", "perfect"].map(a => rows.find(r => r.pair === pair && r.arm === a));
  const graph = graphs[u.task];
  const cells = { importer: [151, 22], ledger: [346, 22], holds: [346, 144], credit: [151, 144] };
  const node = ([role, path]) => {
    const [x, y] = cells[role];
    const labels = [u, g].map((r, i) => {
      const ok = r.scores[role], text = (prepared ? ["R ", "N "] : ["U ", "G "])[i] + (ok ? "✓" : "×");
      return '<text x="' + (16 + 62 * i) + '" y="71" font-size="15" font-weight="bold" fill="' +
        (ok ? "#006b60" : "#9c3516") + '">' + text + '</text>';
    }).join("");
    return '<g transform="translate(' + x + " " + y + ')"><title>' + esc(path) +
      '</title><rect width="148" height="87" rx="3" stroke="#7c9b95" fill="#fff"/>' +
      '<text x="14" y="25" font-size="17" font-weight="600">' + esc(names[role]) +
      '</text><text x="14" y="45" font-size="12" font-family="monospace">' + esc(path.split("/")[1].split(".")[0]) +
      '</text>' + labels + '</g>';
  };
  html("diagram", '<svg viewBox="0 0 516 255" role="img" aria-label="Audit affects importer then ledger then hold, and independently credit. Grades are in the table.">' +
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10z" fill="#315d57"/></marker></defs>' +
    '<g stroke="#315d57" stroke-width="2" fill="none" marker-end="url(#arrow)">' +
    '<path d="M111 125 H129 V65 H145"/><path d="M111 125 H129 V187 H145"/><path d="M299 65 H340"/><path d="M420 109 V138"/></g>' +
    '<rect x="13" y="99" width="98" height="51" rx="3" fill="#152e32"/><text x="62" y="131" font-size="18" text-anchor="middle" fill="white">Audit</text>' +
    Object.entries(graph.nodes).map(node).join("") + "</svg>");
  expectedChanges(u.task);
  if (prepared) return preparedPair(p);
  set("graphnote", "Evaluator graph. U is unaided and G is guided. ✓ means the record passed. " +
    (u.explicit ? "Supplier references were explicit." : "The agent had to join indirect references.") +
    " No population-authored graph was collected in this stage.");
  const lines = [
    ["First pass", ...[u, g].map(r => r.scores.reward ? "Restored" : "Failed")],
    ["Cost", ...[u, g].map(r => usd(r.costs[viewName()], 4))],
    ["Time", ...[u, g].map(r => (r.ms / 1000).toFixed(1) + "s")],
    ["Tool calls", ...[u, g].map(r => int(r.tools))],
    ...Object.entries({ ...names, unaffected: "Unrelated", within_scope: "Scope" }).map(([key, title]) =>
      [title, ...[u, g].map(r => r.scores[key] ? "Pass" : "Fail")]),
  ];
  html("results", "<h3>" + esc(label[u.client]) + " · " + esc(u.event) + "</h3>" + table(["", "Unaided", "Guided"], lines));
  function usage(r) {
    const counts = (name, t) => [name, int(t.input), int(t.cached), int(t.short ?? t.created), int(t.extended), int(t.output)];
    const lines = r.requests.map((t, i) => counts(i + 1, t));
    if (r.unallocated_output) lines.push(counts("Session only", { output: r.unallocated_output }));
    lines.push(counts("Total", r.usage));
    return table(["Request", "Input", "Read", "Short write", "Extended", "Output"], lines) +
      (r.unallocated_output ? '<p class="caption">The Claude stream reported partial output counts. The final receipt supplied ' +
        int(r.unallocated_output) + " additional output tokens at the same rate. The session total agrees with the client estimate of " +
        usd(r.estimated, 7) + " under observed pricing.</p>" : "");
  }
  const details = [u, g].map(r => '<p><b>' + (r.arm === "perfect" ? "Guided" : "Unaided") + " · ran " +
      (r.position === 1 ? "first" : "second") + '</b> · ' + esc(r.model) + ' · ' + esc(r.effort) +
      ' · ' + esc(r.version) + '</p><p class="caption mono">Edited ' + (r.changed.map(esc).join(", ") || "no records") +
      '<br>Commit ' + esc(r.base) + '<br>Session digest ' + esc(r.session_sha256) + '</p>' +
      usage(r)).join("<br>");
  html("requestTable", details);
}

function scenario() {
  const observed = prepared ? assumptions() : atDepth(amount("depth"));
  const p = amount("frequency") / 100, minimum = amount("accuracy") / 100;
  set("probability", pct(p));
  set("rmin", pct(minimum));
  const ordinary = amount("ordinary"), fixed = amount("setup") / amount("horizon") + 8 * amount("capture");
  const a = { quiet: ordinary, event: ordinary + observed.u.attempt, r: observed.u.rate, q: 1 };
  const b = { quiet: ordinary + fixed, event: ordinary + fixed + observed.g.attempt, r: observed.g.rate, q: 1 };
  const x = crossings(a, b);
  const points = Array.from({ length: 101 }, (_, i) => i / 100);
  const metric = byId("metric").value;
  const value = (t, q) => cycle(t, q)[metric];
  const max = metric === "success" ? 1 : Math.max(.001, ...[a, b].flatMap(t => points.map(q => value(t, q))));
  const X = q => 69 + q * 408, Y = k => 204 - (k / max) * 164;
  const tick = (col, y, t, color = "#d1e4e0", anchor = "start") =>
    '<text x="' + col + '" y="' + y + '" fill="' + color + '" font-size="13" text-anchor="' + anchor + '">' + esc(t) + '</text>';
  const path = (t, color, dash) => {
    const coordinates = points.filter(q => value(t, q) !== null).map(q => X(q) + "," + Y(value(t, q))).join(" ");
    const current = value(t, p);
    return '<polyline points="' + coordinates + '" stroke-width="3" stroke="' + color + '" fill="none" stroke-dasharray="' + dash + '"/>' +
      (current === null ? "" : '<circle r="5" cx="' + X(p) + '" cy="' + Y(current) + '" fill="' + color + '"/>');
  };
  html("chart", '<svg viewBox="0 0 506 235" role="img" aria-label="' +
    esc(byId("metric").selectedOptions[0].text) + ' across correction probabilities">' +
    tick(69, 18, "━━ Unaided", "#fff") + tick(226, 18, "┅┅ Guided", "#c7fa88") +
    [0, .5, 1].map(t => '<path stroke="#496265" d="M69 ' + Y(t * max) + ' h408"/>' +
      tick(61, Y(t * max) + 5, metric === "success" ? pct(t) : usd(t * max, max < 1 ? 3 : 2), "#d1e4e0", "end") +
      tick(X(t), 226, pct(t), "#d1e4e0", "middle")).join("") +
    '<path stroke="#95aead" d="M' + X(p) + ' 40 v164"/>' + path(a, "#fff", "") + path(b, "#c7fa88", "7 4") + "</svg>");
  const roots = x.coincident ? "Equal wherever defined" : x.roots.map(pct).join(", ") || "None";
  const left = cycle(a, p), right = cycle(b, p);
  const limit = captureLimit(observed, p, ordinary, amount("setup"), amount("horizon"));
  const allowance = limit === null ? "No price comparison at zero success" :
    limit < -1e-10 ? "Even free capture exceeds the cost target" :
      "Capture ceiling after backfill " + usd(Math.max(0, limit), 6) + " per assignment";
  html("scenarioResult", "<strong>" + (prepared ? "Example · " : "") + decision(a, b, p, minimum) + "</strong>" +
    "Map budget per guided repair " + usd(observed.budget, 6) + "<br>" +
    allowance + "<br>" +
    (p * 12.5).toFixed(2) + " corrections per 100 assignments · Map upkeep " + usd(fixed, 6) + " per cycle<br>" +
    "Equal cost per success at p &nbsp; " + roots + "<br>" +
    table(["Per cycle", "Unaided", "Guided"], [
      ["Expense", usd(left.cost), usd(right.cost)], ["Success", pct(left.success), pct(right.success)],
      ["Per success", usd(left.k), usd(right.k)], ["On correction", pct(a.r), pct(b.r)],
    ]));
}

function audit() {
  const sample = filtered();
  const total = k => sample.reduce((s, r) => s + r.usage[k], 0);
  const restores = sample.reduce((s, r) => s + r.scores.reward, 0);
  const spend = sample.reduce((s, r) => s + r.costs[viewName()], 0);
  set("design", label[client] + " · " + restores + " of " + sample.length +
    " sessions restored the full project. Each received one 300-second attempt, including checks. Hidden scoring required correct future imports, historical balances, decisions, evidence and preservation of unrelated work.");
  set("money", "The selected trials consumed " + int(total("input")) + " input tokens (" +
    pct(total("cached") / total("input")) + " cached) and " + int(total("output")) + " output tokens. Estimated total " +
    usd(spend) + " at the selected rates. These figures exclude infrastructure and human time.");
  html("trials", table(["Pair", "Seed", "Depth", "Event", "Client", "Order", "Arm", "USD", "Seconds", "Restored"],
    sample.map(r => [r.pair, r.seed, r.depth, r.event, label[r.client], r.position, r.arm,
      usd(r.costs[viewName()], 4), (r.ms / 1000).toFixed(1), r.scores.reward ? "Yes" : "No"])));
  html("rates", "<p>Standard rates frozen 30 December 2026 UTC, dollars per million tokens. The second Codex rate applies above 272,000 input tokens in one request.</p>" +
    table(["Model", "Input", "Read", "Short", "Extended", "Output"], [
      ["GPT-6.3 Astra", ...rates.codex], ["Astra · long", ...rates.codex_long], ["Opus 5.5", ...rates.claude],
    ]) + '<p class="caption">The prior Harbor pilot had ' + pilot.invocations + " invocations with " + pct(pilot.cached_share) +
    " of input cached. Scaling fresh starts to 64 attempts suggested " + usd(pilot.proxy_64.observed, 2) +
    " at base rates or " + usd(pilot.proxy_64.all_writes, 2) + " at short-write rates. " +
    (prepared ? "" : "The largest absolute gap between the Claude estimate and observed calculation was " +
    usd(summary.max_claude_estimate_gap, 6) + ". ") + "None of these estimates is an invoice.</p>");
  set("hash", "Protocol revision " + data.revision + " · Plan SHA-256 " + data.plan_sha256 +
    (data.accounting_harness && data.accounting_harness !== data.harness ?
      " · Accounting amendment after session 5 · Harness SHA-256 " + data.accounting_harness : ""));
  if (prepared) preparedAudit();
}

function routing() {
  if (!data.routing) return;
  byId("routing").hidden = false;
  const { leases, maps } = data.routing;
  const record = maps[byId("map").value];
  const roles = [...Object.keys(names), "reconciliation", "dispatch", "contact", "statement"];
  html("coverage", table(["Responsibility", "Affected", "Retrieved", "Result"], roles.map(key => {
    const actual = Object.hasOwn(names, key), match = record.found.includes(key);
    return [names[key] || key, actual ? "Yes" : "No", match ? "Yes" : "No",
      actual === match ? "Correct" : match ? "Extra review" : "Miss"];
  })));
  set("routeNote", "Recall " + pct(record.recall) + " · Precision " + pct(record.precision) +
    " · Confirmed " + record.confirmed + " of " + record.found.length + ". A cited reference alone is possible evidence. " +
    "In a separate lease check, the Hub matched " + leases.resolvedBefore + " resolved owner just before expiry and " +
    leases.atExpiry + " at expiry.");
}
byId("map").addEventListener("change", routing);
function render() { history(); inspect(); scenario(); audit(); }
for (const button of document.querySelectorAll("button[data-client]")) {
  button.addEventListener("click", () => {
    client = button.dataset.client;
    for (const other of document.querySelectorAll("button[data-client]")) other.setAttribute("aria-pressed", String(other === button));
    choosePair();
    render();
  });
}
byId("view").addEventListener("change", render);
byId("pair").addEventListener("change", inspect);
for (const [id, step] of [["prev", -1], ["next", 1]]) byId(id).addEventListener("click", () => {
  const s = byId("pair");
  s.selectedIndex = (s.selectedIndex + step + s.length) % s.length;
  inspect();
});
for (const element of document.querySelectorAll(".scenario input, .scenario select")) element.addEventListener("input", scenario);
cover();
routing();
choosePair();
render();
