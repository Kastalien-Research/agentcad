# Independent action oracle

Python 3.11+ standard library. The experiment runner chooses the condition, seed and target outside this module. Use the same family, target, seed and random label permutation for a matched comparison. Keep grading code and hidden cases outside the model context.

1. Pick one of the 12 slugs in `FAMILIES`. `options(family)` returns four English action descriptions in index order 0 to 3. Permute opaque labels independently of the target.
2. `example(family, target, seed)` returns one JSON-compatible input and expected result. Inputs are identical across all four targets for that seed. `apply(family, index, value)` executes a predeclared transformation on a well-formed family input.
3. Parse the model's answer as exactly one known label. Count malformed, missing and multiple choices as failures. Map that label back to an integer and call `grade(family, target, choice, seed)`. Unknown choices return false. Never pass model code to the runner.
4. The grader executes the candidate and target on six other inputs. It checks all six even on a mismatch. Every canonical JSON result must match exactly, including type and list order. Object key order is irrelevant. One episode yields one Boolean outcome.

## Validation

Run `python3 -B -m unittest -v test_oracle` in this directory. On Python 3.13.2 all five tests passed. The suite compares 48 actions against hand-computed results, checks 132 seeds across all 12 families and seven positions for distinct action outputs, and verifies 25,344 target and choice combinations. It also checks that hidden inputs differ from public inputs, the candidate executes on all six hidden inputs, equivalent behavior passes and malformed choices fail. The 6,336 public pairs tested occupied 10 to 62 compact JSON characters.

The four actions deliberately differ on every generated example. A correct action choice therefore predicts the grader outcome. Hidden executions verify behavior and do not increase the sample size. Seed variation changes values within a template. Some numerical templates have only 11 distinct public inputs, so deduplicate on actual input where novelty matters. The score measures selection of a fixed operation. Arbitrary code generation, client integration and broader model quality remain untested. The grader saw no model responses.
