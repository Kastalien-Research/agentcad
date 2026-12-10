# Reviewer-controlled RFC 0002 verification

The build team submits a full Git commit SHA. The reviewer chooses an independently approved verifier SHA, runs the assessment, and retains the evidence. Build agents can use the local grader throughout implementation. Accept a release from the reviewer's completed official run for the exact submitted SHA.

## Set up the reviewer

Use a reviewer machine, VM, or OS account whose checkout, evidence store, Docker daemon and credentials are inaccessible to the build agents. Running both roles with the same unrestricted OS account or shared Docker daemon grants the build team control of the reviewer. With cloud implementation agents and a local reviewer, keep the reviewer checkout, evidence and Docker credentials outside the cloud workspace. The reviewer is a trusted operator. Keep the reviewed pin in reviewer-owned storage and supply it independently of the candidate submission.

```sh
git clone https://github.com/Kastalien-Research/claude-teams-hub.git verifier
cd verifier
git checkout --detach "$VERIFIER_SHA"
pnpm install --frozen-lockfile
install -d -m 700 "$EVIDENCE_ROOT"
```

Use a fresh checkout and dependencies installed from that checkout's lockfile. Use a local Docker Engine with Compose v2, Node 22 or newer, and the pinned pnpm. Initial image and package downloads need registry access. Restrict build-time network access to dependency sources on a reviewer environment with sensitive local services.

Fetch the candidate commit into this checkout's object database. Keep the reviewer checkout at the approved pin. For example, a GitHub PR can be fetched with `git fetch origin "refs/pull/$PR_NUMBER/head"`. Compare `git rev-parse FETCH_HEAD` with the submitted SHA.

```sh
node graders/rfc0002/official/grade.mjs \
  --verifier "$VERIFIER_SHA" --candidate "$CANDIDATE_SHA" \
  --evidence-dir "$EVIDENCE_ROOT" \
  --setup-probe scripts/release-setup --observe
```

Supply the implementation's actual setup executable relative to the candidate tree. Omit the probe or `--observe` for a partial run. Missing evidence leaves the corresponding checks unverified. The supervised observation session covers the gap, two interrupted recipients, and autonomous fast-agent/MCPJam handoff. The reviewer later runs the pinned soft rubric on selected episodes. [Evidence collection and advisory review](observing.md)

The command exports the submitted commit from Git objects into a fresh build context. Its Docker recipe, dependencies used by the verifier, Compose topology, setup relay, client exchanges, journal reads and assertions come from the reviewer. Candidate build scripts, the product's own regression suite, the Hub, its workspace cell implementation and its release setup probe run inside disposable environments. The normal-test exit status records what the candidate's suite reported. The verifier exercises the RFC contract independently over the wire.

The direct journal reads depend on the deployed WorkspaceCell. Before starting the cells, the verifier validates the candidate’s deployment entry and metadata against the reviewed configuration. It invokes the pinned celld engine and esbuild on three isolated project trees: the reviewed cell with its own locked dependencies, the submitted cell before the candidate build, and the cell with the files and dependencies the build actually produced. The complete emitted module bytes must match in all three. The deployment publishes the verified candidate bytes, and the run trace records their digest. If an implementation needs to change the cell, review that oracle revision separately and advance the verifier pin before accepting its results.

Each run writes a private `report.json` with both Git SHAs, a unique run ID, per-check outcomes, and the release verdict. Treat code 0 and a matching completed pass report as acceptance. Code 1 means a completed unverified verdict and code 2 means the command could not finish. Original captures and command logs stay in the reviewer's evidence store. Review changes to the grader and pin a new verifier revision separately from the candidate under assessment.

## Check the boundary before the build

```sh
node graders/rfc0002/official/baseline-control.mjs \
  --verifier "$VERIFIER_SHA" --evidence-dir "$EVIDENCE_ROOT"
```

This control constructs a commit from the pre-RFC baseline with one change. Its local release grader always reports success. It confirms that success in a container, then requires the official run to build the product, execute its normal tests, contact its actual services, fail A1–A3, and record A4–A5 as unrun. A Docker outage or incomplete build cannot satisfy the control.
