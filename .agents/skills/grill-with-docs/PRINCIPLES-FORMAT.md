# Decision Principles Format

Project-scoped decision heuristics live in `.agents/docs/DECISION-PRINCIPLES.md` in the repository root.

Create `.agents/docs/DECISION-PRINCIPLES.md` lazily: **never** create it upfront, and **never** write to it mid-session without explicit user confirmation at the end of a session.

## Purpose & Abstraction Test

ADRs record **what** specific hard-to-reverse decision was made for a given feature and why.
Decision Principles capture **how** this project makes trade-offs across features — the user's underlying decision logic.

Before proposing a candidate principle, apply the **Abstraction Test**:

> *"If you strip the feature name and specific library/table names, does this still express a reusable judgment for future decisions in this repo?"*

- ❌ Too specific (belongs in an ADR, not here): `"Use Postgres SKIP LOCKED instead of BullMQ for webhook retries."`
- ✅ Reusable principle: `"Prefer reusing existing infrastructure over introducing new stateful middleware until measured throughput exceeds current capacity."`

## Markdown Structure

```markdown
# Decision Principles

Project-scoped decision heuristics distilled from past design sessions.

## Active Principles

### P01: {Short actionable principle title}
- **Status**: hypothesis | validated (evidence: N)
- **Domain**: {comma-separated tags, e.g. architecture, persistence, api, ux}
- **When**: {Context / trigger condition where this principle applies}
- **Rule**: {Actionable decision logic}
- **Trade-off**: {What cost is accepted in exchange for what benefit}
- **Unless**: {Explicit boundaries / exceptions where this principle does NOT apply}
- **Evidence**:
  - `YYYY-MM-DD`: {1-sentence concrete decision or ADR-NNNN reference}

## Superseded / Retired
- ~~**P00**: {Short title}~~ — {Why retired or superseded, YYYY-MM-DD}
```

## Numbering

Scan existing `### P\d+:` headings and retired `**P\d+**` entries in `.agents/docs/DECISION-PRINCIPLES.md`, take the highest integer, and increment by one (`P01`, `P02`, ...). Never reuse retired IDs.

## Lifecycle & Confidence Statuses

1. **`hypothesis` (evidence: 1)**
   - Extracted from a single observation or choice.
   - **Allowed use**: Improves option recommendations and framing in future rounds.
   - **Forbidden use**: NEVER use a `hypothesis` to auto-resolve a frontier decision.
2. **`validated` (evidence: N ≥ 2, or explicitly confirmed by user)**
   - Reinforced across at least two distinct decisions, OR explicitly promoted to `validated` by the user during end-of-session review.
   - **Allowed use**: Eligible to auto-resolve Two-Way Door decisions and fast-track One-Way Door decisions.
3. **Override Signal (Highest Value)**
   - When the user overrides a recommendation or an `autoResolved` item backed by `Pxx`, treat that override as high-signal feedback.
   - Extract the boundary condition from their choice and rationale, and propose a **`refine`** update that sharpens `When` / `Unless` (or **`retire`** if the principle itself was reversed).

## Three-Tier Routing Protocol (Reversibility × Principle Match)

Classify every frontier question along two axes — **Reversibility** and **Principle Alignment** — before deciding how to present it:

| Reversibility | Principle Match | Tier | Agent & UI Behavior |
| :--- | :--- | :--- | :--- |
| **Two-Way Door** (local, cheap to reverse, isolated blast radius) | Matches `validated` principle(s) with **no conflict** | **1. Auto-Resolve** (`autoResolved[]`) | Omit from main frontier questions; decide automatically; disclose transparently in the board's Auto-Resolved section with 1-click override. |
| **One-Way Door** (schema, public API/contract, architecture boundary, high lock-in) | Matches `validated` principle(s) with **no conflict** | **2. Fast-Track Confirm** (`mode: "fast-track"`) | Keep in frontier; pre-select the aligned recommendation with `[Pxx]` badge for 1-click confirmation. |
| Any | No match, only `hypothesis` match, or **two principles conflict** | **3. Full Comparison** (`mode: "full"` or `"conflict"`) | Present full As-Is vs Options visual comparison; highlight conflicting principles when `mode: "conflict"`. |

## Consolidation & Anti-Rot Rules

Unbounded append-only rule files degrade model attention and accumulate contradictions. Enforce these bounds at end-of-session review:

- **Lean Cap**: Target **≤ 15–20 active principles** (~150 lines max). Keep each `Evidence` list to the **3–4 most recent/representative entries**.
- **Merge Duplicates**: If a newly distilled pattern overlaps an existing `Pxx`, propose a `refine` / `promote` update instead of adding a near-duplicate `Pyy`.
- **Resolve Contradictions**: If two active principles conflict without clear boundaries, propose sharpening their `Unless` clauses or retiring the obsolete one.
- **No Unapproved Writes**: All `add`, `promote`, `refine`, and `retire` operations must be explicitly confirmed by the user at session end before writing `.agents/docs/DECISION-PRINCIPLES.md`.
