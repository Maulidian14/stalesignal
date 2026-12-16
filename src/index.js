// StaleSignal: Rovo actions that find stale Jira work, explain why each
// item stalled, and (only after explicit confirmation) nudge its owner.
// Finding candidates uses Jira JQL (the right tool for "not updated in N
// days"); explaining them uses Teamwork Graph context (assignee's teams,
// recent commenters, linked goals). The same stale list powers the Jira
// project page (src/frontend/index.jsx via src/resolvers.js).
//
// Every action answers JSON that Rovo turns into prose. Anything that might
// be partial goes into `notes`, and the agent prompt turns that into
// "this may be incomplete" instead of "there is nothing". Teamwork Graph is
// a Preview API: when a source cannot be read, notes say so in plain words
// and the affected signal is reported as unknown — never as empty, and
// never with the raw GraphQL schema error.

import api, { route } from "@forge/api";
import { twgAll, Q, userAri, workItemAri, accountIdFromAri } from "./twg.js";

const log = (event, data) => console.log(JSON.stringify({ stalesignal: event, ...data }));

const DAY_MS = 24 * 60 * 60 * 1000;
const DONE_STATUS = /^(done|closed|resolved)$/i;
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

const clampInt = (value, fallback, min, max) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

const daysSince = (isoDate) => {
  const ms = Date.now() - new Date(isoDate).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.floor(ms / DAY_MS);
};

// Rovo puts the person chatting in payload.context.accountId.
const askerOf = (payload) => payload?.context?.accountId || null;

const issueKeyOf = (payload) =>
  String(payload?.issueKey || payload?.context?.jira?.issueKey || "").trim().toUpperCase();

// Plain-words note for a Teamwork Graph source that could not be read.
// `source` is a noun phrase such as "comments" or "the assignee's teams".
// The raw schema error stays in the server log (see twg.js).
const unreadableNote = (source) =>
  `${source} could not be read from Teamwork Graph, so that part is unknown (not empty).`;

// Jira REST: search issues with JQL. Returns { issues, total } or { error }.
async function searchIssues(jql, maxResults, fields) {
  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jql,
      fields: fields || ["summary", "status", "assignee", "reporter", "updated", "issuelinks", "priority"],
      maxResults,
    }),
  });

  if (!res.ok) {
    return { error: `issue search failed (${res.status})` };
  }

  const body = await res.json();
  const issues = Array.isArray(body.issues) ? body.issues : [];
  // The new /search/jql endpoint omits `total` (it returns isLast +
  // nextPageToken instead), so a missing total must fall back to the
  // page size — otherwise staleCount reports 0 while items are returned.
  return {
    issues,
    total: Number.isFinite(body.total) ? body.total : issues.length,
    isLast: body.isLast,
  };
}

const staleRow = (issue) => ({
  key: issue.key,
  summary: issue.fields?.summary || "",
  status: issue.fields?.status?.name || null,
  assignee: issue.fields?.assignee?.displayName || null,
  assigneeAccountId: issue.fields?.assignee?.accountId || null,
  daysSinceUpdate: daysSince(issue.fields?.updated),
  webUrl: issue.self ? issue.self.replace(/\/rest\/api\/3\/issue\/.*$/, `/browse/${issue.key}`) : null,
});

const openBlockersOf = (fields) =>
  (fields?.issuelinks || [])
    .filter(
      (link) =>
        link.type?.inward?.toLowerCase().includes("blocked by") &&
        link.inwardIssue?.fields?.status &&
        !DONE_STATUS.test(link.inwardIssue.fields.status.name)
    )
    .map((link) => ({
      key: link.inwardIssue.key,
      summary: link.inwardIssue.fields.summary || "",
      status: link.inwardIssue.fields.status.name,
    }));

// Action 1: find work items not updated in N days, optionally in one project.
export async function findStaleIssues(payload) {
  const t0 = Date.now();
  const notes = [];

  const days = clampInt(payload?.daysStale, 14, 1, 365);
  const maxResults = clampInt(payload?.maxResults, 10, 1, 25);
  const project = String(payload?.projectKey || "").trim().toUpperCase();
  if (project && !/^[A-Z][A-Z0-9]+$/.test(project)) {
    return { error: `"${payload.projectKey}" is not a valid project key. Use a key such as PROJ.` };
  }

  const jql = `${project ? `project = ${project} AND ` : ""}updated <= -${days}d AND statusCategory != Done ORDER BY updated ASC`;
  const result = await searchIssues(jql, maxResults);
  if (result.error) {
    return { error: result.error };
  }

  const items = result.issues.map(staleRow);
  if (result.total > items.length) {
    notes.push(`showing the ${items.length} stalest of ${result.total} matching items`);
  } else if (result.isLast === false) {
    notes.push(`showing the ${items.length} stalest — more matching items exist`);
  }

  log("find-stale-issues", { ms: Date.now() - t0, days, project: project || null, found: result.total });
  return { daysStale: days, project: project || null, staleCount: result.total, items, notes };
}

// Teams a person belongs to, via Teamwork Graph.
// Returns { teams, ok } — ok=false means unreadable, NOT "in no teams".
async function teamsOf(accountId, notes) {
  const r = await twgAll(
    "userTeams",
    Q.userTeams,
    { userId: userAri(accountId) },
    "atlassianUserInTeams",
    4,
    Q.userTeamsMinimal
  );
  if (!r.ok) {
    notes.push(unreadableNote("teams"));
  } else if (!r.complete) {
    notes.push("team list may be incomplete");
  }
  return {
    ok: r.ok,
    teams: r.nodes
      .filter((t) => t.id)
      .map((t) => ({ id: t.id, name: t.displayName || t.name || null })),
  };
}

// Action 2: explain why one work item stalled.
export async function explainStall(payload) {
  const t0 = Date.now();
  const notes = [];

  const key = issueKeyOf(payload);
  if (!key) {
    return { error: "Which work item? Give me a key such as PROJ-12, or open the item and ask again." };
  }

  // Jira REST first: a 404 tells the person plainly they cannot see the item,
  // and the response carries the numeric id the graph ARI needs.
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${key}?fields=summary,status,assignee,reporter,updated,issuelinks,priority`
  );
  if (res.status === 404) {
    return { error: `${key} does not exist or you cannot see it.` };
  }
  if (!res.ok) {
    return { error: `Could not read ${key} (${res.status}).` };
  }

  const issue = await res.json();
  const fields = issue.fields || {};
  const cloudId = payload?.context?.cloudId;
  const ari = workItemAri(cloudId, issue.id);
  const assignee = fields.assignee || null;

  const [comments, goals, assigneeTeamsResult] = await Promise.all([
    twgAll("itemComments", Q.itemComments, { id: ari, since: "P90D" }, "jiraWorkItemComments", 4, Q.itemCommentsMinimal),
    twgAll("itemGoals", Q.itemGoals, { id: ari }, "jiraWorkItemGoals", 4, Q.itemGoalsMinimal),
    assignee ? teamsOf(assignee.accountId, notes) : Promise.resolve({ ok: true, teams: [] }),
  ]);
  const assigneeTeams = assigneeTeamsResult.teams;

  if (!comments.ok) notes.push(unreadableNote("comments"));
  if (!goals.ok) notes.push(unreadableNote("linked goals"));

  const days = daysSince(fields.updated);
  const openBlockers = openBlockersOf(fields);

  const commenters = [...new Set(comments.nodes.map((c) => c.author?.name).filter(Boolean))];
  const lastCommentAt = comments.nodes.reduce(
    (latest, c) => (c.createdAt && (!latest || c.createdAt > latest) ? c.createdAt : latest),
    null
  );

  // Stall reasons, most telling first. A signal whose source could not be
  // read is "unknown" — it must never be reported as silent / no-goal.
  const reasons = [];
  if (!assignee) {
    reasons.push({ code: "no-assignee", detail: "Nobody owns this item." });
  }
  if (openBlockers.length > 0) {
    reasons.push({
      code: "blocked",
      detail: `Blocked by ${openBlockers.length} open item(s): ${openBlockers.map((b) => b.key).join(", ")}.`,
    });
  }
  if (assigneeTeamsResult.ok && assigneeTeams.length >= 3) {
    const names = assigneeTeams.map((t) => t.name).filter(Boolean);
    reasons.push({
      code: "assignee-spread-thin",
      detail: `${assignee.displayName} belongs to ${assigneeTeams.length} teams${names.length ? ` (${names.join(", ")})` : ""}.`,
    });
  }
  if (comments.ok && comments.nodes.length === 0) {
    reasons.push({ code: "silent", detail: "No comments in the last 90 days." });
  }
  if (goals.ok && goals.nodes.length === 0) {
    reasons.push({ code: "no-goal", detail: "Not linked to any goal, so nothing pulls it forward." });
  }
  reasons.push({ code: "stale-since", detail: `Last updated ${days} day(s) ago.` });

  log("explain-stall", {
    ms: Date.now() - t0,
    key,
    days,
    blockers: openBlockers.length,
    comments: comments.ok ? comments.nodes.length : null,
    goals: goals.ok ? goals.nodes.length : null,
  });

  return {
    workItem: {
      key,
      summary: fields.summary || "",
      status: fields.status?.name || null,
      priority: fields.priority?.name || null,
      assignee: assignee?.displayName || null,
      reporter: fields.reporter?.displayName || null,
      daysSinceUpdate: days,
    },
    verdict: reasons[0]?.detail || "No clear stall signal found.",
    reasons,
    blockers: openBlockers,
    assigneeTeams: assigneeTeams.map((t) => t.name).filter(Boolean),
    commentersLast90Days: comments.ok ? commenters : null,
    lastCommentAt: comments.ok ? lastCommentAt : null,
    goals: goals.ok ? goals.nodes.map((g) => ({ name: g.name || null, url: g.url || null })) : null,
    notes,
  };
}

// Action 3: stale-work digest for a team the asker belongs to.
export async function staleTeamDigest(payload) {
  const t0 = Date.now();
  const notes = [];

  const asker = askerOf(payload);
  if (!asker) {
    return { error: "I could not tell who is asking." };
  }

  const days = clampInt(payload?.daysStale, 14, 1, 365);
  const wanted = String(payload?.team || "").trim().toLowerCase();

  // Curated queries start from a user id or a team id, not a team name, so
  // teams are found through the asker.
  const { ok: teamsOk, teams: myTeams } = await teamsOf(asker, notes);
  if (!teamsOk) {
    return {
      error:
        "Your teams could not be read from Teamwork Graph right now, so I cannot build a team digest. That does not mean you have no team — please try again later.",
      notes,
    };
  }

  const namedTeams = myTeams.filter((t) => t.name);
  const team = wanted
    ? namedTeams.find((t) => t.name.toLowerCase().includes(wanted))
    : namedTeams[0] || myTeams[0];

  if (!team && wanted) {
    return {
      error: `You are not in a team called "${payload.team}". Your teams: ${namedTeams.map((t) => t.name).join(", ") || "none"}.`,
    };
  }
  if (!team) {
    return { error: "You are not in any Atlassian team yet.", notes };
  }
  const teamName = team.name || "your team";

  const members = await twgAll(
    "teamMembers",
    Q.teamMembers,
    { teamAri: team.id },
    "atlassianTeamMembers",
    4,
    Q.teamMembersMinimal
  );
  if (!members.ok) {
    return {
      error: `Members of ${teamName} could not be read from Teamwork Graph right now, so the digest is unknown (not empty).`,
      notes,
    };
  }

  const memberRows = members.nodes
    .map((m) => ({
      accountId: m.accountId || accountIdFromAri(m.id),
      name: m.name || m.displayName || null,
    }))
    .filter((m) => m.accountId);

  // One small JQL search per member, sequentially, to stay inside Rovo's
  // per-action time budget and Jira's rate limits.
  const rows = [];
  for (const member of memberRows.slice(0, 10)) {
    const safeId = String(member.accountId).replace(/"/g, '\\"');
    const result = await searchIssues(
      `assignee = "${safeId}" AND updated <= -${days}d AND statusCategory != Done ORDER BY updated ASC`,
      5
    );
    const displayName = member.name || member.accountId;
    if (result.error) {
      notes.push(`stale work for ${displayName} could not be read: ${result.error}`);
      rows.push({ name: displayName, staleCount: null, stale: [] });
      continue;
    }
    rows.push({ name: displayName, staleCount: result.total, stale: result.issues.map(staleRow) });
  }

  if (memberRows.length > 10) {
    notes.push(`showing 10 of ${memberRows.length} members`);
  }

  const totalStale = rows.reduce((sum, r) => sum + (r.staleCount || 0), 0);
  log("stale-team-digest", { ms: Date.now() - t0, team: teamName, members: memberRows.length, totalStale });

  return { team: teamName, daysStale: days, totalStale, members: rows, notes: [...new Set(notes)] };
}

// --- Nudge (write action) -------------------------------------------------
// Posts a reminder comment on a stale item. Confirmation is mandatory:
// without confirm === true nothing is written, whoever calls (Rovo agent,
// MCP tool, or the project page button, which asks first in a modal).

const adfParagraph = (content) => ({ type: "paragraph", content });
const adfText = (text) => ({ type: "text", text });

export async function nudgeStaleIssue(payload) {
  const key = issueKeyOf(payload);
  if (!key || !ISSUE_KEY.test(key)) {
    return { nudged: false, error: "Which work item? Give me a key such as PROJ-12." };
  }

  if (payload?.confirm !== true) {
    return {
      nudged: false,
      requiresConfirmation: true,
      issueKey: key,
      error: `Not sent. Nudging ${key} posts a public comment on the item, so it needs explicit confirmation first (confirm=true).`,
    };
  }

  const customMessage = String(payload?.message || "").trim().slice(0, 500);

  const readRes = await api.asUser().requestJira(
    route`/rest/api/3/issue/${key}?fields=summary,status,assignee,updated`
  );
  if (readRes.status === 404) {
    return { nudged: false, issueKey: key, error: `${key} does not exist or you cannot see it.` };
  }
  if (!readRes.ok) {
    return { nudged: false, issueKey: key, error: `Could not read ${key} (${readRes.status}), so no comment was posted.` };
  }

  const issue = await readRes.json();
  const fields = issue.fields || {};
  const assignee = fields.assignee || null;
  const days = daysSince(fields.updated);

  const intro = assignee
    ? [adfText("Hi "), { type: "mention", attrs: { id: assignee.accountId, text: `@${assignee.displayName}` } }, adfText(",")]
    : [adfText("Hi team,")];
  const body = {
    type: "doc",
    version: 1,
    content: [
      adfParagraph(intro),
      adfParagraph([
        adfText(
          customMessage ||
            `StaleSignal nudge: ${key} ("${fields.summary || ""}") has not been updated for ${days} day(s) and is still ${fields.status?.name || "open"}. ` +
              "Could you add a quick update — progress, a blocker, or a new owner — so this does not rot?"
        ),
      ]),
    ],
  };

  const postRes = await api.asUser().requestJira(route`/rest/api/3/issue/${key}/comment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body }),
  });
  if (!postRes.ok) {
    return {
      nudged: false,
      issueKey: key,
      error: `The reminder comment could not be posted to ${key} (${postRes.status}). Nothing was written.`,
    };
  }

  const comment = await postRes.json().catch(() => ({}));
  log("nudge-stale-issue", { key, days, assignee: assignee?.displayName || null });
  return {
    nudged: true,
    issueKey: key,
    commentId: comment.id || null,
    assignee: assignee?.displayName || null,
    daysSinceUpdate: days,
    message: `Reminder comment posted on ${key}${assignee ? ` for ${assignee.displayName}` : " (no assignee to mention)"}.`,
  };
}

// --- Project page data ------------------------------------------------------
// Stale items for one project, each with its stall reasons, plus a
// per-member summary. Used by the jira:projectPage resolver.

export async function getProjectStaleData(payload) {
  const notes = [];
  const days = clampInt(payload?.daysStale, 14, 1, 365);
  const project = String(payload?.projectKey || "").trim().toUpperCase();
  if (!project || !/^[A-Z][A-Z0-9]+$/.test(project)) {
    return { error: "Open StaleSignal from inside a Jira project so it knows which project to scan.", items: [], members: [], notes };
  }

  const jql = `project = ${project} AND updated <= -${days}d AND statusCategory != Done ORDER BY updated ASC`;
  const result = await searchIssues(jql, 25, [
    "summary",
    "status",
    "assignee",
    "reporter",
    "updated",
    "issuelinks",
    "priority",
    "comment",
  ]);
  if (result.error) {
    return { error: `Stale items for ${project} could not be read (${result.error}).`, items: [], members: [], notes };
  }
  if (result.isLast === false) {
    notes.push(`showing the ${result.issues.length} stalest items — more matching items exist`);
  }

  const cloudId = payload?.context?.cloudId;
  let goalsUnreadable = false;

  const items = await Promise.all(
    result.issues.map(async (issue) => {
      const fields = issue.fields || {};
      const row = staleRow(issue);
      const blockers = openBlockersOf(fields);

      const comments = fields.comment?.comments || [];
      const lastCommentAt = comments.reduce(
        (latest, c) => (c.created && (!latest || c.created > latest) ? c.created : latest),
        null
      );
      const commentDays = lastCommentAt ? daysSince(lastCommentAt) : null;

      let goals = null;
      if (cloudId && issue.id) {
        const g = await twgAll(
          "itemGoals",
          Q.itemGoals,
          { id: workItemAri(cloudId, issue.id) },
          "jiraWorkItemGoals",
          1,
          Q.itemGoalsMinimal
        );
        if (g.ok) {
          goals = g.nodes.map((n) => ({ name: n.name || null, url: n.url || null }));
        } else {
          goalsUnreadable = true;
        }
      }

      const reasons = [];
      if (!row.assignee) reasons.push({ code: "no-assignee", detail: "Nobody owns this item." });
      if (blockers.length > 0) {
        reasons.push({
          code: "blocked",
          detail: `Blocked by ${blockers.map((b) => b.key).join(", ")}.`,
        });
      }
      if (commentDays === null) {
        reasons.push({ code: "silent", detail: "No comments yet." });
      } else if (commentDays >= days) {
        reasons.push({ code: "silent", detail: `Last comment ${commentDays} day(s) ago.` });
      }
      if (goals !== null && goals.length === 0) {
        reasons.push({ code: "no-goal", detail: "Not linked to any goal." });
      }
      if (reasons.length === 0) {
        reasons.push({ code: "stale-since", detail: `Last updated ${row.daysSinceUpdate} day(s) ago.` });
      }

      return { ...row, blockers, lastCommentAt, goals, reasons };
    })
  );

  if (goalsUnreadable) notes.push(unreadableNote("linked goals"));
  if (!cloudId && items.length > 0) notes.push("linked goals could not be checked (no site context)");

  const byMember = new Map();
  for (const item of items) {
    const name = item.assignee || "Unassigned";
    const entry = byMember.get(name) || { name, staleCount: 0, stalestDays: 0, keys: [] };
    entry.staleCount += 1;
    entry.stalestDays = Math.max(entry.stalestDays, item.daysSinceUpdate);
    entry.keys.push(item.key);
    byMember.set(name, entry);
  }
  const members = [...byMember.values()].sort((a, b) => b.staleCount - a.staleCount || b.stalestDays - a.stalestDays);

  log("project-stale-data", { project, days, found: items.length });
  return { project, daysStale: days, staleCount: items.length, items, members, notes: [...new Set(notes)] };
}
