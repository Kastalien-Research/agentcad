export const PATTERNS_COOKBOOK = `# Thoughtbox Patterns Cookbook

**Quick Reference Guide for AI Agents**

This guide shows you how to use the Thoughtbox tool flexibly to solve complex problems. The tool supports multiple reasoning patterns without requiring different code - just use the parameters creatively.

---

## Core Concept

Use a unique number for each thought in the session. Omit the number to append after the highest one. To correct an earlier entry, submit a new thought that refers to it.

### Basic Parameters
- \`thought\`: Your reasoning step
- \`thoughtNumber\`: Logical position (1 to N)
- \`totalThoughts\`: Estimated total (adjustable)
- \`nextThoughtNeeded\`: Continue thinking?

### Extension Parameters
- \`isRevision\`: Updating a previous thought?
- \`revisesThought\`: Which thought to revise

---

## Core Patterns

### 1. Forward Thinking (Traditional)

**When to use:** Exploration, discovery, open-ended analysis, brainstorming

**How it works:** Progress sequentially from 1 → 2 → 3 → ... → N

**Example:**
\`\`\`
Thought 1: Identify the problem - "Users complain checkout is slow"
Thought 2: Gather data - "Average checkout: 45 seconds, target: 10 seconds"
Thought 3: Analyze root causes - "3 API calls, 2 database queries, no caching"
Thought 4: Brainstorm solutions - "Add Redis cache, optimize queries, parallel API calls"
Thought 5: Evaluate options - "Caching gives biggest impact for least effort"
Thought 6: Conclusion - "Implement Redis cache for product data"
\`\`\`

**Key:** Let each thought build naturally on the previous one.

---

### 2. Backward Thinking (Goal-Driven)

**When to use:** Planning projects, system design, working from known goals

**How it works:** Start at thought N (desired end), work back to thought 1 (starting point)

**Example:**
\`\`\`
Thought 10: Final state - "API handles 10k req/s with <100ms latency"
Thought 9: Before that - "Load testing completed, autoscaling verified"
Thought 8: Before that - "Monitoring and alerting operational"
Thought 7: Before that - "Caching layer implemented"
...
Thought 1: Starting point - "Current system: 1k req/s, 500ms latency"
\`\`\`

**Key:** For each thought, ask "What must be true immediately before this?"

---

### 3. Comparing alternatives

Give each option its own finding in the same session. A short label and
a shared criterion make the comparison easy to follow.

| Thought | Type | Content |
| --- | --- | --- |
| 5 | question | Which database meets the checkout requirements? |
| 6 | finding | PostgreSQL can enforce the required relationships. |
| 7 | finding | A document store would need additional application checks. |
| 8 | synthesis | Choose PostgreSQL because checkout requires those relationships. |

---

### 4. Revision (Updating Previous Thoughts)

**When to use:** Discovered error, gained new information, refined understanding

**How it works:** Mark a thought as revising a previous one

**Parameters:**
\`\`\`javascript
isRevision: true
revisesThought: 4
\`\`\`

**Example:**
\`\`\`
Thought 4: "Identified 3 stakeholders: developers, users, managers"
...
Thought 9:
isRevision: true
revisesThought: 4
thought: "REVISION: Missed critical stakeholder - security team needs compliance reporting"
\`\`\`

**Key:** Intellectual honesty > appearing perfect. Revise when you learn.

---

### 5. Interleaved Thinking (Reason ↔ Action Loops)

**When to use:** Tool-oriented reasoning; adaptive task execution where thinking and acting must stay synchronized

**How it works:** Alternate between reasoning steps (inside Thoughtbox) and external tool actions. Each reasoning step carries state forward, updates based on tool results, and decides the next move. Continue looping until the task's defined "gates" or checkpoints are reached.

**Example:**
\`\`\`
Thought 1: "TASK: Create plan to refactor app for Vercel AI SDK"
Thought 2: "INVENTORY: List all tools via mcp__* → tooling-inventory.md"
Thought 3: "ASSESS: Tools are sufficient (Firecrawl + Context7 enable info retrieval)"
Thought 4: "STRATEGIZE: Backward-plan steps to produce refactor plan → strategy.md"
Thought 5: "EXECUTE LOOP: Use Thoughtbox to reason, then invoke tools, reason again"
Thought 6: "GATE 1 reached: Draft plan validated, move to next phase"
Thought 7: "GATE 2 reached: Final plan complete"
Thought 8: "FINALIZE: Write final-answer.md, clear folder if requested"
\`\`\`

**Key:** Think → Act → Reflect → Act → Reflect. Maintain reasoning continuity between actions; update strategy dynamically using the results of each tool call.

---

### 6. First Principles Thinking

**When to use:** Innovation, challenging assumptions, deep understanding

**Pattern:** Break down to fundamentals, rebuild from foundation

**Example:**
\`\`\`
Thought 20: "What is authentication really about? Identity verification + access control"
Thought 21: "Identity: Something you know, have, or are (password, token, biometric)"
Thought 22: "Access: Permissions mapped to verified identity"
Thought 23: "From first principles: Need verification system + permission system"
\`\`\`

---

## Combining Patterns

Most complex problems benefit from multiple patterns:

**Example: Architecture Decision**
1. Forward thinking (thoughts 1-10): Explore current system
2. Compare three architecture options in thoughts 11–20
3. Backward thinking (thoughts 21-25): Work back from requirements
4. First principles (thoughts 26-30): Break down to fundamentals
5. Synthesis (thought 31): Make final decision

### Adjusting totalThoughts

Start with an estimate, but adjust freely:

\`\`\`
Thought 1: totalThoughts: 20
...
Thought 15: "Realized this is more complex than expected"
Thought 16: totalThoughts: 40  // Adjusted upward
\`\`\`

---

## Quick Decision Guide

**I need to...**

- **Explore a new problem** → Forward thinking (1→N)
- **Plan a project** → Backward thinking (N→1)
- **Compare options** → Findings + synthesis
- **Fix an error** → Revision
- **Challenge assumptions** → First principles
- **Coordinate reasoning with tool actions** → Interleaved thinking
- **Design architecture** → Backward + comparison + synthesis

---

## Best Practices

### 0. One Thought Per Tool Call
Submit one \`tb.thought()\` per \`thoughtbox_execute\` call. Read the returned number before referencing that entry in a later call.

### 1. Start with Problem Statement
Your thought 1 should clearly define what you're trying to solve.

### 2. Use Backward Thinking for Goals
If you know the destination, work backward to find the path.

### 3. Compare alternatives early
Don't commit to one approach before exploring alternatives.

### 4. Revise Without Shame
Update earlier thoughts when you learn new information.

### 5. Synthesize Explicitly
Don't just end - create synthesis thoughts that integrate your findings.

### 6. Meta-Reflect Periodically
Every 20-30 thoughts, step back and assess your approach.

---

## Common Anti-Patterns

❌ **Sequential rigidity**: Don't force yourself to go 1→2→3 if jumping makes sense

❌ Comparing options against different criteria makes the final choice hard to justify.

❌ **Revision abuse**: Constant revision without forward progress is wheel-spinning

❌ **Premature convergence**: Deciding before exploring alternatives

❌ **Under-estimation**: Starting with totalThoughts too low, constantly adjusting

---

## Requesting This Guide

Read the MCP resource \`thoughtbox://patterns-cookbook\` to retrieve the current guide.

---

## Accessing Thoughtbox

### Code Mode Access

Call \`tb.thought\` through the \`thoughtbox_execute\` tool:

\`\`\`javascript
async () => tb.thought({
  thought: "Your reasoning step",
  thoughtType: "reasoning",
  thoughtNumber: 1,
  totalThoughts: 10,
  nextThoughtNeeded: true
});
\`\`\`

---

## Remember

The tool doesn't tell you **how** to think - it provides **structure for** your thinking. Use it creatively, adapt it to your problem, and don't be constrained by apparent limitations. The flexibility is the power.

**When in doubt:** Trust your reasoning instincts and use the parameters to support your natural thought process.`;
