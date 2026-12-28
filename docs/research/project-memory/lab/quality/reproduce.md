# Replaying the model studies

[Findings](README.md) · [Command study](commands.md) · [Automatic delivery](routing-results.md) · [Replication](replication-results.md)

No network calls, credentials, database installation or model downloads are needed for analysis. The examples are synthetic. Use Python 3.11 or newer with SQLite and assertions enabled. From this directory run the following commands.

```sh
python3 -B study.py
python3 -B methods/analysis.py --self-test
(cd grader && python3 -B -m unittest -v test_oracle)
python3 -B report.py
python3 -B routing.py
python3 -B routing_score.py --self-test
python3 -B routing_score.py
python3 -B crosscheck.py
python3 -B blind/audit.py --self-test
python3 -B replication.py
python3 -B replication_score.py
```

The larger [offline verifier](../verify.py) includes these checks. Running `python3 -B trial.py` separately performs a **mock** rehearsal with known correct selections. These are not observed model scores.

## Inspect one decision in a browser

[explore.py](explore.py) reads the saved choices and reconstructs the exact cards and action labels. It emits a standalone HTML file with filters for the two model snapshots, stable or changed routing and generic hit or miss. The project list includes failures and controls. The earlier route, the submitted lead, current route, exact samples and choices are displayed separately. Green marks a current example. A correct final choice is scored against the six held-out executions. The unfiltered scores and primary tests are in the study reports.

```sh
python3 -B explore.py --replication > replication-view.html
python3 -B explore.py --routing > routing-view.html
```

Open the generated file locally. The viewer uses inline JavaScript and has no remote assets. It reads no API keys or project data. The adjacent [template](explorer.html) needs the generated dataset and cannot serve as a report on its own. Filters change only the display. Do not promote a filtered finding into a new primary outcome.

## Provenance

Before each study the coordinator hashed the plan, scripts, generated cases and actual scheduled array and recorded the lock digest in the project coordination channel. The coordinator read each record back before dispatch. The first digest preceded any Study 1 results. The second preceded the follow-up and binds the first study's cleaned observations. These are internal commitments, without independent public timestamp certification. The independent grader and analysis authors saw no model outputs when preparing their components. An opposing Claude Code review challenged the first protocol before the freeze. The coordinator designed the follow-up after observing the first result. The last digest binds the fresh replication, five blocks of seeds, prior routing observations, [blind scoring code](blind/audit.py) and [audit note](blind/README.md). A separate Codex agent prepared the blinded check without previewing provider outputs. The primary comparisons were set before each corresponding run. Additional diagnostics are labeled descriptive.

| Study | Pre-dispatch manifest | SHA-256 of that file |
|---|---|---|
| Commands | [lock.json](lock.json) | `db332508ed4f512883d545fd30c26a810f495b58c5f09d65e542a3083b680e04` |
| Routing | [routing-lock.json](routing-lock.json) | `ff25f2819688b60c05a48d73a57d0e840c3ddc2df49ea98531157e92f182d2c2` |
| Replication | [replication-lock.json](replication-lock.json) | `2d38fe08f85daf89bf37be6d50e6d9ae18fe1b504a91522c9e0de6ef1a9c6738` |

The shared [transport](../provider.py) is the file named `local_only/provider.py` in these locks. It has the same digest. The archived verifier resolves that alias to the parent directory. The source names in the manifests are retained exactly. The earlier private key loaders and raw operating logs are excluded.

[Command observations](observations.jsonl), [routing observations](routing-observations.jsonl) and [replication observations](replication-observations.jsonl) are line-delimited JSON arrays. Line one names the columns. The remaining lines are **in local dispatch ID order**, which can differ from completion order across workers. The coordinator joined the private before-send and after-send records by ID, checked exact correspondence and retained the following minimal representations.

- The provider and model snapshot, episode and stage. `handoff`, `prior` and `lead` are setup calls. A `2` suffix indicates a continuation after a read. Each study restarts its local counter. Relative millisecond offsets do not identify a provider request.
- A digest of the prompt text for Study 1 and of the serialized request body for the two forced-choice studies. Replays recreate the site assignments, model-conditioned selection and SQLite queries. All arm decisions are checked in order within each episode. Each provider's episode order in the first study can interleave across three workers. In both forced-choice studies there is one worker per provider.
- HTTP status, observed completion flag, counts, reported usage where available, timing and cost in **microdollars**. An HTTP 200 alone does not count as a successful completion. Provider response headers, conversation bodies, tool-call IDs, account identifiers and authentication material are excluded.
- For Study 1, the normalized and capped handoff, prior letter or unavailable marker, and accepted command or rejection category. Seven retained strings end with a space because the 180-character cut followed normalization. Replay preserves those bytes. The scorer cannot reinterpret discarded malformed text. In both forced-choice studies only the selected enumerated value or null survives. Multiple, missing or nonconforming calls cannot become successful selections.

[report.py](report.py) and [routing_score.py](routing_score.py) accept `--cells` for model-level data and `--json` for reconstructed statistics. The former emits 960 assignments. The routing study groups the four treatment outcomes into each of 96 model–episode records. [crosscheck.py](crosscheck.py) independently recomputes the primary differences directly from target indices and counts the exact tails by convolution. This guards against divergence between the behavioral grader and the known action library. It shares the generator and cleaned records, so it cannot certify the historical provider calls.

[replication_score.py](replication_score.py) also accepts `--cells` or `--json`. It reconciles all 2,400 calls to the locked manifest, emits 480 paired records and checks the primary result against the independent convolution. Cases and slot order are reproduced by `replication.design()` using [the frozen seeds](replication-seeds.json). The test uses the same compact body serialization as the original run.

## Scope of a live replication

A new run spends quota and must use its **own** approved budget, private empty output directory and authorization for both providers. Verify contemporary models, rates, routing and policy first. No live call is required to read or review this research. The scripts accept only the two provider API credentials via their process environment. No dotenv loader is included. Protect the output as private even for synthetic tasks.

- [trial.py](trial.py) uses `--live-study EXTERNAL_DIRECTORY` for the frozen command study. It permits 1,920 attempts, has a $3 nominal accounting guard and stops on repeated failures. Run the offline hash verification before considering a fresh dispatch.
- [routing.py](routing.py) uses `--live-routing EXTERNAL_DIRECTORY` for the separate routing study. It verifies its lock, permits 480 attempts and has a $1.25 nominal guard. Put the directory outside the archive and its parent. This uses [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling) and [Anthropic tool choice](https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use). The functions select fictional local data. No model-provided code is executed.

- [replication.py](replication.py) runs a preflight only by default. The separate `--live-replication EXTERNAL_DIRECTORY` option permits 2,400 new synthetic calls under a $4 nominal guard. Its directory must be new and outside the archive and parent. No outcomes are graded by the dispatch program.

These are independent programs. A new execution of one does not debit the other's local limit. The original coordinator additionally checked total request and estimated cost headroom across the first two runs before the second launch. The third experiment had a separate explicit allocation. Estimated rates and reservation arithmetic are separate from provider-side billing limits. Never overwrite the original records. Preserve new starts and completions separately, including failures, version changes and missing usage. A new run can produce different answers.
