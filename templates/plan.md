# Plan: <feature name>

<!-- Every "## " heading below is required unless it ends in "(optional)". Keep the headings exactly.
     mas checks: every REQUIREMENTS ID is covered by a task; every contributed ID (SECURITY_REQUIREMENTS,
     TEST_CASES) is covered by a task or listed under "Not covered"; task fields and the track block. -->

## Architecture decisions
<!-- The decisions that shape the code: approach, modules touched, data changes, and why. -->

## API contract (optional)
<!-- REQUIRED when both FE and BE tracks run: endpoints / messages, request and response shapes, errors.
     Both tracks build against exactly this. -->

## Track ownership
<!-- Which folders each track may change, as one fenced block with the info string "yaml tracks".
     List exactly the feature's tracks; refine the defaults from project.yaml if needed:

```yaml tracks
fe: ["client/**"]
be: ["server/**"]
```
-->

## Tasks
<!-- One block per task, numbered without gaps:

### TASKS-1 · <short title>
Track: be · Complexity: standard — <one-line reason for the level>
Covers: REQUIREMENTS-1, TEST_CASES-2
<what to do, precise enough to implement without asking>

Track: one of the feature's tracks. Complexity: trivial | standard | complex | critical (CONCEPT.md section 9.2).
-->

## Order and dependencies
<!-- Which tasks depend on which; what can run in parallel. -->

## Not covered (optional)
<!-- Contributed IDs you deliberately don't address, one per line: "- TEST_CASES-4: <why>".
     The user sees these when approving the plan. -->

## BLOCKER (optional)
<!-- Only if you can't plan without a decision from the user: what's wrong, options, recommendation. -->
