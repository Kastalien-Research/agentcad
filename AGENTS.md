# Unicomplex and Decision Wiki

Before an agent can edit or delete code in a module for the first time in a
session, that agent must receive every governing decision, its full rationale
and every recorded reversal condition in its own context. Include global
decisions and every matching module. Hold all parallel attempts until delivery
is complete.

This is why Decision Wiki exists. People and agents have already worked out why
the code behaves as it does and what would justify changing it. Each agent needs
that knowledge before making a change that might affect a teammate. When an
impact still occurs, keep the ping and the conversation in the affected
agent’s channel.

Read [the project contract](docs/reference/decision-wiki.md) and
[Decision Wiki D-0010](https://github.com/Kastalien-Research/decision-wiki/blob/321c6691e0e70d4b9afb606de2e3f34401612055/decisions/D-0010.md)
before changing this behavior. A preview, a link, an attempt to send context,
or a teammate’s receipt cannot unlock a module.

Verify the behavior with real clients. Inspect what reached each client,
the order of held changes, the files on disk, and the saved decisions. An
agent’s explanation or the wording of a message never determines success.
See the [direct-use workflow](docs/reference/decision-wiki.md#direct-use).
