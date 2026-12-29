# Why decision-wiki exists

Before an agent can edit or delete code in a module for the first time in a session,
the agent must receive every governing decision for that module, its entire rationale
and all recorded reversal conditions in its own model context. Include globals and
every matching module. Each agent needs its own delivery. Hold parallel attempts
until delivery is complete. A preview, a link, a sibling's receipt or a flag set
while preparing the output cannot satisfy this requirement.

Preserve this behavior in the plugin and in AgentCAD. Read [D-0010](decisions/D-0010.md)
and the [current hook contract](README.md#hooks) before changing it.

Use direct agent runs to establish the result. Inspect the delivered records, order
of tool calls, changed files and saved state. Agent prose and claims of compliance
have no bearing on pass or fail. Offline tests help diagnose failures. See
[Testing](README.md#testing) for how to run each check.
