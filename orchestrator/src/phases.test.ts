import { test } from "node:test";
import assert from "node:assert/strict";
import { assemblePrompt, MissingInstructions } from "./assemble.js";
import { documentSections, nextPhase, participatingRoles, templateSections, validateOutputs } from "./phases.js";
import { CONFIG, ROOT, healthyMachine, masFiles } from "./testing.js";

const BRIEF_OK = `# Brief: x

## Request
Reset password by email.

## Related knowledge
None found (searched "password", "email").

## Current project state
server/auth has login only.

## Open questions
1. How long is a reset link valid?

## Knowledge for roles
Nothing role-specific.
`;
const LESSONS_OK = "# Lessons\n\n## Lessons\nNothing notable.\n";

function machine() {
  const m = healthyMachine();
  Object.assign(m.files, masFiles());
  return m;
}

test("template sections: all required except those marked (optional)", () => {
  const t = masFiles()[`${ROOT}/templates/brief.md`] ?? "";
  assert.deepEqual(templateSections(t), [
    { heading: "Request", optional: false },
    { heading: "Related knowledge", optional: false },
    { heading: "Current project state", optional: false },
    { heading: "Open questions", optional: false },
    { heading: "Knowledge for roles", optional: false },
    { heading: "BLOCKER", optional: true },
  ]);
});

test("document sections ignore HTML comments", () => {
  const s = documentSections("## A\n<!-- hint -->\n\n## B\ntext\n");
  assert.equal(s.get("a"), "");
  assert.equal(s.get("b"), "text");
});

test("valid outputs pass; missing files, sections and empty sections are named", async () => {
  const m = machine();
  const outputs = [{ file: "brief.md", template: "brief.md" }, { file: "lessons/architect-intake.md", template: "lessons.md" }];
  m.files["/s/brief.md"] = BRIEF_OK;
  m.files["/s/lessons/architect-intake.md"] = LESSONS_OK;
  assert.deepEqual(await validateOutputs(m, "/s", `${ROOT}/templates`, outputs), { problems: [], blocker: undefined });

  m.files["/s/brief.md"] = BRIEF_OK.replace("## Open questions\n1. How long is a reset link valid?\n", "").replace("server/auth has login only.", "<!-- todo -->");
  delete m.files["/s/lessons/architect-intake.md"];
  assert.deepEqual((await validateOutputs(m, "/s", `${ROOT}/templates`, outputs)).problems, [
    'brief.md: section "## Current project state" is empty',
    'brief.md: missing section "## Open questions"',
    "lessons/architect-intake.md: missing",
  ]);
});

test("a filled BLOCKER section is reported; an empty one is not", async () => {
  const m = machine();
  const outputs = [{ file: "brief.md", template: "brief.md" }];
  m.files["/s/brief.md"] = `${BRIEF_OK}\n## BLOCKER (optional)\n<!-- none -->\n`;
  assert.equal((await validateOutputs(m, "/s", `${ROOT}/templates`, outputs)).blocker, undefined);
  m.files["/s/brief.md"] = `${BRIEF_OK}\n## BLOCKER\nThe repo has no server code. Options: A, B. Recommend A.\n`;
  assert.match((await validateOutputs(m, "/s", `${ROOT}/templates`, outputs)).blocker ?? "", /no server code/);
});

test("participating roles: owners of picked phases plus contributors whose phase is picked", () => {
  const base = ["intake", "clarify", "planning", "implementation", "acceptance", "publish", "save_kb"] as const;
  assert.deepEqual(participatingRoles(CONFIG, base), ["architect", "fe-dev", "be-dev", "librarian"]);
  assert.deepEqual(participatingRoles(CONFIG, [...base, "testing", "security_audit"]), [
    "architect", "fe-dev", "be-dev", "qa", "security", "librarian",
  ]);
});

test("next phase follows workflow order over the picked phases", () => {
  assert.equal(nextPhase(["intake", "clarify", "planning"], "intake"), "clarify");
  assert.equal(nextPhase(["intake", "planning", "testing"], "planning"), "testing");
  assert.equal(nextPhase(["intake", "save_kb"], "save_kb"), null);
});

test("prompt: AGENTS.md + role as system; phase, task and templates as prompt", async () => {
  const p = await assemblePrompt(machine(), ROOT, {
    feature: "0001-x", phase: "intake", agent: "architect", roles: ["architect", "qa"], tracks: ["be"],
    inputs: [".agents/features/0001-x/request.md"], staging: ".agents/features/0001-x/.staging/intake-r1",
    outputs: [{ file: "brief.md", template: "brief.md" }, { file: "lessons/architect-intake.md", template: "lessons.md" }],
  });
  assert.match(p.system, /^# mas: rules for every agent[\s\S]*# Role: architect/);
  assert.match(p.prompt, /^# Phase: Intake/);
  assert.match(p.prompt, /Roles taking part in this feature: architect, qa/);
  assert.match(p.prompt, /- `\.agents\/features\/0001-x\/\.staging\/intake-r1\/brief\.md` \(template: brief\.md\)/);
  assert.match(p.prompt, /## Template: brief\.md\n\n```markdown\n# Brief/);
  assert.match(p.prompt, /## Template: lessons\.md/);
});

test("a missing instruction file is reported by path", async () => {
  const m = machine();
  delete m.files[`${ROOT}/roles/architect.md`];
  await assert.rejects(
    assemblePrompt(m, ROOT, { feature: "f", phase: "intake", agent: "architect", roles: [], tracks: [], inputs: [], staging: "s", outputs: [] }),
    (e: Error) => e instanceof MissingInstructions && e.message.includes("roles/architect.md"),
  );
});
