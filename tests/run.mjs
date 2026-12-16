// Offline smoke test for StaleSignal's three actions (mocked Forge APIs).
// Run with: npm test
import { register } from "node:module";
register(new URL("./hooks.mjs", import.meta.url));

const { findStaleIssues, explainStall, staleTeamDigest, nudgeStaleIssue, getProjectStaleData } =
  await import(new URL("../src/index.js", import.meta.url).href);
const { __jiraCalls, __twgControl } = await import(new URL("./mock-forge-api.mjs", import.meta.url).href);

let failures = 0;
const check = (label, cond, extra) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${extra !== undefined ? ` — ${extra}` : ""}`);
  if (!cond) failures++;
};

// --- Action 1: find stale issues ---
const found = await findStaleIssues({ projectKey: "PROJ", daysStale: 14, maxResults: 10 });
check("find: 2 items", found.items?.length === 2, JSON.stringify(found.items?.map((i) => i.key)));
check("find: stalest first (20d then 16d)", found.items?.[0]?.daysSinceUpdate === 20 && found.items?.[1]?.daysSinceUpdate === 16);
check("find: staleCount 2", found.staleCount === 2);
check("find: no-assignee item has null assignee", found.items?.[1]?.assignee === null);
const badProject = await findStaleIssues({ projectKey: "bad key!" });
check("find: invalid project key rejected", !!badProject.error);

// --- Action 2: explain one stall ---
const explained = await explainStall({ issueKey: "PROJ-12", context: { cloudId: "cloud-1" } });
check("explain: verdict is the blocker reason", explained.verdict?.includes("PROJ-9"), explained.verdict);
const codes = (explained.reasons || []).map((r) => r.code);
check("explain: blocked reason present", codes.includes("blocked"));
check("explain: spread-thin reason present (3 teams)", codes.includes("assignee-spread-thin"));
check("explain: silent reason present (0 comments)", codes.includes("silent"));
check("explain: no-goal reason present", codes.includes("no-goal"));
check("explain: only 1 open blocker (resolved one filtered)", explained.blockers?.length === 1 && explained.blockers[0].key === "PROJ-9");
check("explain: 3 assignee teams", explained.assigneeTeams?.length === 3);
check("explain: 20 days stale", explained.workItem?.daysSinceUpdate === 20);
const missing = await explainStall({ issueKey: "NOPE-1", context: { cloudId: "cloud-1" } });
check("explain: missing item gives plain error", !!missing.error && missing.error.includes("cannot see it"));
const noKey = await explainStall({ context: {} });
check("explain: no key asks for one", !!noKey.error && noKey.error.includes("Which work item"));

// --- Action 3: team digest ---
const digest = await staleTeamDigest({ team: "Platform", daysStale: 14, context: { accountId: "user-1" } });
check("digest: team resolved", digest.team === "Platform");
check("digest: 2 members", digest.members?.length === 2, JSON.stringify(digest.members?.map((m) => m.name)));
check("digest: total stale 2", digest.totalStale === 2);
const wrongTeam = await staleTeamDigest({ team: "Nope", context: { accountId: "user-1" } });
check("digest: unknown team lists user's teams", !!wrongTeam.error && wrongTeam.error.includes("Platform"));
const noAsker = await staleTeamDigest({ team: "Platform", context: {} });
check("digest: no asker gives plain error", !!noAsker.error);

// --- Action 4: nudge (write, confirmation mandatory) ---
const commentPosts = () => __jiraCalls.filter((c) => c.method === "POST" && c.path.includes("/comment"));
const beforeNudge = commentPosts().length;
const unconfirmed = await nudgeStaleIssue({ issueKey: "PROJ-12" });
check("nudge: without confirm refused", unconfirmed.nudged === false && unconfirmed.requiresConfirmation === true);
const falseConfirm = await nudgeStaleIssue({ issueKey: "PROJ-12", confirm: false });
check("nudge: confirm=false refused", falseConfirm.nudged === false);
const stringConfirm = await nudgeStaleIssue({ issueKey: "PROJ-12", confirm: "true" });
check("nudge: confirm='true' (string) refused", stringConfirm.nudged === false);
check("nudge: refused nudges write nothing", commentPosts().length === beforeNudge);
const nudged = await nudgeStaleIssue({ issueKey: "PROJ-12", confirm: true });
check("nudge: confirm=true posts comment", nudged.nudged === true && nudged.commentId === "10099", nudged.message);
check("nudge: exactly one comment POST", commentPosts().length === beforeNudge + 1);
const nudgeBody = JSON.parse(commentPosts().at(-1).body);
const nudgeText = JSON.stringify(nudgeBody);
check("nudge: comment mentions assignee accountId", nudgeText.includes('"type":"mention"') && nudgeText.includes("acc-1"));
check("nudge: comment states days idle", nudgeText.includes("20 day(s)"));
const nudgeMissing = await nudgeStaleIssue({ issueKey: "NOPE-1", confirm: true });
check("nudge: missing item plain error, no write", nudgeMissing.nudged === false && commentPosts().length === beforeNudge + 1);

// --- Teamwork Graph FieldUndefined (demo-video failure) handled cleanly ---
__twgControl.failOps = new Set(["stalesignal_itemComments", "stalesignal_itemGoals", "stalesignal_userTeams"]);
const explainedDegraded = await explainStall({ issueKey: "PROJ-12", context: { cloudId: "cloud-1" } });
const degradedText = JSON.stringify(explainedDegraded);
check("twg-down explain: no raw ValidationError/FieldUndefined in output", !/ValidationError|FieldUndefined/.test(degradedText));
const degradedCodes = (explainedDegraded.reasons || []).map((r) => r.code);
check("twg-down explain: no false silent/no-goal reasons", !degradedCodes.includes("silent") && !degradedCodes.includes("no-goal"));
check("twg-down explain: comments/goals unknown (null), not empty", explainedDegraded.commentersLast90Days === null && explainedDegraded.goals === null);
check("twg-down explain: honest notes present", explainedDegraded.notes.some((n) => n.includes("could not be read")));
check("twg-down explain: Jira-side verdict still works", explainedDegraded.verdict?.includes("PROJ-9"), explainedDegraded.verdict);
const digestDegraded = await staleTeamDigest({ daysStale: 14, context: { accountId: "user-1" } });
check("twg-down digest: unreadable teams, not 'no team'", !!digestDegraded.error && digestDegraded.error.includes("could not be read") && !/ValidationError|FieldUndefined/.test(JSON.stringify(digestDegraded)));
__twgControl.failOps = new Set();

// --- Project page data ---
const projectData = await getProjectStaleData({ projectKey: "PROJ", daysStale: 14, context: { cloudId: "cloud-1" } });
check("project: 2 stale items", projectData.items?.length === 2);
check("project: item has days idle + reasons", projectData.items?.[0]?.daysSinceUpdate === 20 && projectData.items[0].reasons.length > 0);
check("project: unassigned item flagged no-assignee", projectData.items?.[1]?.reasons.some((r) => r.code === "no-assignee"));
check("project: per-member summary", projectData.members?.length === 2 && projectData.members.some((m) => m.name === "Unassigned" && m.staleCount === 1));
const projectNoKey = await getProjectStaleData({ daysStale: 14, context: {} });
check("project: missing project key plain error", !!projectNoKey.error);

// --- Project page resolver wiring ---
const { handler } = await import(new URL("../src/resolvers.js", import.meta.url).href);
const viaResolver = await handler({
  call: { functionKey: "getProjectStale", payload: { daysStale: 14 } },
  context: { cloudId: "cloud-1", accountId: "user-1", extension: { project: { key: "PROJ" } } },
});
check("resolver: getProjectStale reads project from context", viaResolver.project === "PROJ" && viaResolver.items.length === 2);
const resolverRefused = await handler({
  call: { functionKey: "nudgeStaleIssue", payload: { issueKey: "PROJ-12" } },
  context: { cloudId: "cloud-1" },
});
check("resolver: nudge without confirm refused", resolverRefused.nudged === false && resolverRefused.requiresConfirmation === true);

console.log(failures === 0 ? "\nALL SMOKE TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
