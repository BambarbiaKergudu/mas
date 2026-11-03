# Phase: Intake

## Goal
Collect what is already known before anyone asks the user questions: the request, related
knowledge from past projects, and the current state of the project. The output, `brief.md`,
is the starting point for Clarify and, later, for every other role.

## Steps
1. Read the request.
2. Explore the project only as far as the request needs: structure, the modules it touches,
   how similar things are done today, tests, and the project's own `CLAUDE.md` / README.
3. Search the knowledge base (`kb_search`) for decisions, patterns and pitfalls related to the
   request and the project's stack. If the tool is not available or finds nothing, say so in the
   brief.
4. Write `brief.md` following its template. In **Knowledge for roles**, write a section only for
   the roles listed in your task as taking part in this feature.
5. Write your lessons file.

## Not in this phase
- No requirements, design or plan: those come from Clarify, Design and Planning.
- No code changes. You only write to your staging folder.

## Done when
- Every template section is present and filled (or says explicitly why it is empty).
- Open questions are ones Clarify must answer; questions you could answer from the code, you answered.
