## Verdict

**There is no general model-quality claim here.** At best, this supports a causal claim about context and interface packaging: for these two model versions, these 12 families and this scaffold, the intervention changed joint action-and-citation success. Comparing the two models is descriptive unless prespecified.

## Top falsifiers

1. **B-A may be built in.** If the summary omits decisive facts, one exact read wins by restoring them. That shows information access, not better reasoning.
2. **D-C is bundled.** Promotion and tool ordering change together, so neither can be credited. If the promoted card is usually correct, D tests prior accuracy; if C and D differ in visible evidence, it also tests information content.
3. **Leakage or shortcuts.** The directory's IDs, bindings or choice definitions may reveal the answer. Fixed action positions or family templates may do the same.
4. **Citation drives the effect.** Joint success can rise through easier citation while action accuracy stays flat.
5. **Stale bindings.** Pooling changed and unchanged episodes can hide harm from outdated summaries or priors.
6. **Few independent units.** Effective n is about 12 families, not 96 tasks. Two models do not make 24 independent families.
7. **Differential failures.** Tool arms have more ways to fail. Keeping failures in the denominator is right, but measures system reliability as well as decisions.

## Minimum fixes

- **Separate the bundles:** add D1 (promotion only) and D2 (ordering only), or limit the claim to the package. Treat C-B as bundled too.
- **Control B-A:** log read use and whether the summary was sufficient. Add an irrelevant-read or forced-relevant-read control if claiming more than access value.
- **Use F as a reference, not a ceiling:** long context can hurt. Add directory-only and deterministic-solver baselines.
- **Freeze artifacts:** use one identical summary per task across arms, and generate priors without outcome access. Report prior accuracy and stratify by prior correct/wrong.
- **Balance rebinding:** cross it within family (4/4), state when it occurs and what is visible, and prespecify the arm × rebinding interaction.
- **Define scoring:** specify valid citations, multiple valid receipts and abstention credit. Report action, citation, abstention and failure separately.
- **Fix the inference:** average episodes within family, then flip the whole family's paired difference. State the sharp-null or symmetry assumption, since randomized run order alone does not justify it. Holm should cover all four primary tests (two contrasts × two models), or prespecify a pooled estimand.
- **Show power:** simulate with plausible between-family variance, and set a smallest meaningful effect. A null result is not equivalence.
- **Control drift:** pin model versions and settings, interleave arms, and log failures. Single runs leave sampling variance unmeasured; replicate a subset.

## Permitted claim

If the fixes hold: "On these authored synthetic families, package X changed joint success by Y for model Z under this protocol."

Not supported: general model superiority, real-world transformation ability, memory benefits at large, or generalization to new families. Those need independently sampled, held-out families and natural tasks.
