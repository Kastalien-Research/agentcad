# Hub store protection

Claude Code runs `22_protect_hub_state.py` before file edits and Bash commands.
The Hub is the single writer for its filesystem store. An agent can read that
store directly and make changes through the Hub's MCP tools.

Set `HUB_DATA_DIR` to the path used by the server. The hook protects its
`hub` directory and defaults to `~/.team-hub/hub`. It also checks shell
redirects and commands that move, truncate or overwrite files under that
directory.

[Project settings](../settings.json) register the hook for this checkout.
For another project, copy the store-protection entry into that project's
`.claude/settings.json` and point the command at this hook's absolute path.
The hook uses Python 3 and the standard library.
