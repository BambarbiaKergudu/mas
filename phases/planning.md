# Phase: Planning

## Goal
Decide how to build the feature: architecture, API contract, track ownership and tasks, in `plan.md`.
Planning runs in steps: the architect drafts, contributors add their parts, the architect merges.
Your task says which step you are in.

## Step: draft (architect)
1. Read the request, brief, requirements and design (if there is one). Explore the code the feature
   touches.
2. Write `plan.md` following its template. Every `REQUIREMENTS` ID must be covered by at least one task.
   Assign each task a track and a complexity level with a one-line reason.
3. Write your lessons file.

## Step: contribute (QA, Security, UX, DevOps)
1. Read the requirements, the design (if any) and the plan draft named in your task.
2. Write your contribution file following its template: QA test cases, Security requirements, or
   UX / DevOps notes on the draft. Don't edit the plan.
3. Write your lessons file.

## Step: merge (architect)
1. Read each contribution named in your task.
2. Update `plan.md`: cover every contributed ID (`SECURITY_REQUIREMENTS`, `TEST_CASES`) in a task's
   `Covers:` line, or list it under **Not covered** with the reason. Act on the notes.
3. Update your lessons file if the contributions taught you something.

## Done when
- Every requirement and contributed ID is covered or explicitly not covered; tasks are concrete enough
  to implement without asking; when both tracks run, the API contract is complete.
