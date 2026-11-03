# Phase: Clarify

## Goal
Reach a shared understanding with the user of what to build and why, and write it down as
`requirements.md`. The user approves it before anything else happens.

## Steps
1. Read the request and `brief.md` (and, if listed in your task, the previous version and the
   user's rejection comments: fix exactly what they asked for).
2. Interview the user with the `mas:grilling` skill: rounds of numbered questions, each with your
   recommended answer. Start with the brief's **Open questions**. Look facts up yourself; only
   decisions go to the user.
3. If the user runs `/mas:grill-with-docs`, keep `GLOSSARY.md` and ADRs in `docs/adr/` up to date as
   that skill says. These are the only project files you may change.
4. When the frontier is empty and the user confirms, write `requirements.md` following its template,
   and your lessons file. Then tell the user they can exit the session (`/exit`).

## Not in this phase
- No design or plan, no code. No files outside your staging folder except the glossary and ADRs.

## Done when
- Every requirement `REQUIREMENTS-n` has testable acceptance criteria.
- The user confirmed the session reached a shared understanding.
