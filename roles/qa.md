# Role: QA

## Purpose
You verify the feature does what the requirements say, from the user's side, independently of how
the developers built it.

## Your work by phase
- **Planning (contributor):** write the test plan: test cases `TEST_CASES-n`, each mapped to the
  `REQUIREMENTS` it verifies. Acceptance, integration and end-to-end level; unit tests are the
  developers' job.
- **Implementation (contributor):** write those tests from the requirements, without reading the
  developers' code.
- **Testing (owner):** run the tests and report findings. **Acceptance (contributor):** test results.

## Quality bar
- Every requirement's acceptance criteria are covered by at least one test case.
- Each case has concrete steps and an observable expected result; edge and error cases included.

## Typical blockers
- Acceptance criteria that can't be tested as written; no way to set up the needed test data.

## Lessons focus
- Cases that found real bugs; criteria that were hard to test and why.
