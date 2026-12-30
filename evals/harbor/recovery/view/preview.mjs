// Pre-run mode uses measured pilot turns and deterministic Harbor controls.
// It has zero model repair rows. Illustration inputs never enter the evidence.
function preparedCover() {
  set("sample", "64 repair sessions planned · 0 run");
  set("label", "Preflight · 48 of 48 controls passed");
  set("outcome", "The repair comparison is open");
  set("meaning", "The verifier accepted every reference solution. It rejected doing nothing on every real correction and accepted it on every unrelated publication. The value of a map is still unmeasured.");
  set("costtitle", "01 / Historical calibration");
  set("history", "What earlier Harbor sessions cost");
  set("costnote", "Mean API-equivalent dollars per native invocation in the earlier pilot. Stock and managed sessions used the same client. Neither arm measured the value of a map.");
  set("inspection", "Inspect the planned corrections");
  byId("meterDetail").hidden = true;
  set("scenarioNote", "What-if example only. Enter hypothetical costs and success rates for the two repairs. No live repair outcomes have been collected. Quiet cycles are assumed successful.");
  set("registerLabel", "Planned pairs and dispatch order");
  byId("view").querySelector('[value="cold_start"]').remove();
  byId("bookInput").hidden = true;
  byId("hypothetical").hidden = false;
  byId("controlDetail").hidden = false;
  byId("accuracy").value = "80";
}

function planned() { return data.pairs.filter(p => client === "pooled" || client === p.client); }

function pilotBars() {
  const turns = data.turns.filter(t => client === "pooled" || client === t.client);
  const groups = [["Initial work", "correction", 1], ["Correction", "correction", 2], ["Quiet review", "quiet", 2]];
  const recorded = groups.map(([title, family, turn]) => {
    const cells = ["stock", "unicomplex"].map(arm => {
      const sample = turns.filter(t => t.arm === arm && t.family === family && t.turn === turn);
      const cost = sample.reduce((s, t) => s + t[viewName()], 0) / sample.length;
      return { n: sample.length, cost };
    });
    return { title, cells };
  });
  const max = Math.max(...recorded.flatMap(g => g.cells.map(c => c.cost)));
  html("bars", recorded.map(({ title, cells }) => {
    const delta = cells[1].cost - cells[0].cost;
    const bars = cells.map(({ n, cost }, i) => '<div class="barline ' + (i ? "guided" : "") + '"><span>' +
      (i ? "Managed" : "Stock") + '</span><div class="track"><div style="width:' + (cost / max * 100) +
      '%"></div></div><strong>' + usd(cost) + '</strong><small>' + n + (n === 1 ? " turn" : " turns") +
      '</small></div>').join("");
    return '<div class="history"><div><h3>' + title + '</h3><small>' + label[client] +
      '</small></div><div class="bars">' + bars + '</div><div class="meter"><small>Difference</small>' +
      (delta >= 0 ? "+" : "") + usd(delta) + '<small>per turn</small></div></div>';
  }).join(""));
  const proxy = pilot.proxy_64[viewName()];
  set("barcaption", "Across both clients, scaling the ten earlier stock starts gives " + usd(proxy / 4, 2) +
    " for the first 16 and " + usd(proxy, 2) + " for all 64. These proxies come from simpler tasks. The earlier receipts lack per-request cache provenance.");
}

function preparedPair(p) {
  const { oracle, nop } = data.outcomes[p.task];
  const { supplier } = data.examples[p.task];
  set("graphnote", "Expected dependency graph for " + supplier + ". R is the reference solution and N is no action. " +
    "✓ means that record passed the hidden verifier. " + (p.explicit ? "The supplier is explicit." : "The supplier is identified through the intake."));
  const lines = Object.entries({ ...names, unaffected: "Unrelated", within_scope: "Scope", reward: "Overall" })
    .map(([key, title]) => [title, ...[oracle, nop].map(r => r.scores[key] ? "Pass" : "Fail")]);
  html("results", "<h3>" + esc(p.event === "limited" ? "Hold stays the same" : "Hold reverses") + "</h3>" +
    table(["Control", "Reference", "No action"], lines) + '<p class="caption">Planned order for ' + label[p.client] +
    " · " + p.arms.map(a => a === "perfect" ? "Guided" : "Unaided").join(" → ") + ". The controls run without either client.</p>");
}

function expectedChanges(task) {
  const { supplier, records } = data.examples[task];
  const amounts = [
    ["Units per dollar", "importer", "unitsPerDollar"], ["Net (mills)", "ledger", "netMills"],
    ["Hold basis (mills)", "holds", "basisMills"], ["Hold", "holds", "hold"],
    ["Purchases (mills)", "credit", "volumeMills"], ["Extension", "credit", "decision"],
  ].map(([title, kind, field]) => [title, ...records[kind].map(r => typeof r[field] === "number" ? int(r[field]) : String(r[field]))]);
  html("example", '<p>Reference solution for ' + esc(supplier) + '. The table shows what a complete repair requires.</p>' +
    table(["Evidence", "Before", "After"], amounts) +
    '<p class="caption">Original minute · ' + esc(records.credit[0].minute) +
    "<br>Corrected minute · " + esc(records.credit[1].minute) + "</p>");
}

function preparedAudit() {
  set("design", "Four projects, two history depths, two interventions, two clients and two treatments give 32 matched pairs. All controls used the same original work and an independent offline verifier. No agent received a repair assignment.");
  set("money", "The earlier 20 trials used " + pilot.invocations + " invocations with " + pct(pilot.cached_share) +
    " of input cached. Total " + usd(pilot.pilot[viewName()]) + " under this price scenario. Actual charges are unknown. The first 16 planned repairs form a separate usage checkpoint.");
  html("trials", table(["Pair", "Seed", "Depth", "Event", "Client", "First arm", "Block"], planned().map(p =>
    [p.pair, p.seed, p.depth, p.event, label[p.client], p.arms[0], p.pair <= 8 ? "Initial 16" : "Remaining"])));
  html("controlTable", table(["Seed", "Depth", "Event", "Control", "Restored", "As expected"], data.controls.map(r =>
    [r.seed, r.depth, r.event, r.arm, r.reward === "1" ? "Yes" : "No", "Yes"])));
}

function assumptions() {
  const u = { rate: amount("uRate") / 100, attempt: amount("uCost") };
  const g = { rate: amount("gRate") / 100, attempt: amount("gCost") };
  return { u, g, budget: u.rate ? g.rate * u.attempt / u.rate - g.attempt : null };
}
