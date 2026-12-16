// Teamwork Graph client for StaleSignal's Forge backend functions.
//
// How the Teamwork Graph API behaves (verified against Atlassian's docs and a
// live-site walkthrough, Nov 2026):
// - Only curated GraphQL queries are accepted; raw Cypher at request time is refused.
// - Every operation needs a name shaped `[company]_[operation]` (company >= 3 chars,
//   operation >= 4 chars). A bad name comes back as HTTP 200 with a
//   DataFetchingException inside the body, so errors must be read from the body.
// - Curated connections return at most 25 rows per page; page with `after`.
// - A rate-limited call can return zero rows. "Empty plus errors" means
//   "could not read", never "nothing there".
// - requestTeamworkGraph exists on api.asUser() only: results are filtered to
//   what the person chatting can already see.
// - Preview schema caveat (seen in the demo video, Nov 2026): outside the
//   Forge runtime / OAuth context the curated root fields
//   (atlassianUserInTeams, jiraWorkItemComments, jiraWorkItemGoals) can come
//   back as ValidationError FieldUndefined — the field simply is not in the
//   schema that token can see. That raw schema error must never reach the
//   user. Callers get a plain `errorKind` instead and turn it into an honest
//   "could not be read, so this is unknown" note. The raw message is logged
//   server-side only.

import api from "@forge/api";

const OP_PREFIX = "stalesignal_";
const PAGE_SIZE = 25;
const MAX_RETRIES = 3;

const TRANSIENT = /RATE_LIMIT|THROTTL|429|502|503|504/i;
// The Preview schema does not expose this field to this caller. Retrying the
// same selection cannot help; a smaller selection might (see fallbacks in Q),
// and if the root field itself is undefined nothing will — report unknown.
const FIELD_UNAVAILABLE = /FieldUndefined|ValidationError|Cannot query field/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const userAri = (accountId) => `ari:cloud:identity::user/${accountId}`;

export const workItemAri = (cloudId, issueId) =>
  `ari:cloud:jira:${cloudId}:issue/${issueId}`;

// Account id out of a user ARI (ari:cloud:identity::user/<accountId>), for
// minimal selections that only return `id`.
export const accountIdFromAri = (ari) => {
  const tail = String(ari || "").split("/").pop();
  return tail && tail !== ari ? tail : null;
};

// Classify a raw Teamwork Graph failure into a kind callers may show.
// The raw message itself stays in the server log.
export const errorKindOf = (rawError, status = 0) => {
  const text = `${rawError || ""} ${status || ""}`;
  if (FIELD_UNAVAILABLE.test(text)) return "field-unavailable";
  if (TRANSIENT.test(text)) return "rate-limited";
  if (status >= 400) return `http-${status}`;
  return "unreadable";
};

// One GraphQL call as the chatting user, with retries on transient errors.
// Always resolves to { ok, data, error, errorKind, ms } and never throws.
// `error` is the raw message for server logs only — do not show it to users.
export async function twg(opName, query, variables) {
  const operationName = `${OP_PREFIX}${opName}`;
  const text = query.replace("query OP", `query ${operationName}`);
  const started = Date.now();

  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let json = null;

    try {
      const res = await api.asUser().requestTeamworkGraph(text, variables, operationName);
      status = res.status;
      json = await res.json().catch(() => null);
    } catch (e) {
      json = { errors: [{ message: String(e?.message || e) }] };
    }

    const errors = Array.isArray(json?.errors) ? json.errors : [];
    const firstError = errors.length
      ? `${errors[0].extensions?.classification || errors[0].extensions?.errorType || "error"}: ${String(errors[0].message).slice(0, 160)}`
      : status >= 400
        ? `http-${status}`
        : null;

    if (!firstError && json?.data) {
      return { ok: true, data: json.data, ms: Date.now() - started };
    }

    if (attempt < MAX_RETRIES && TRANSIENT.test(`${firstError} ${status}`)) {
      await sleep(Math.min(1200, 200 * 2 ** attempt) + Math.floor(Math.random() * 250));
      continue;
    }

    console.log(
      JSON.stringify({ stalesignal: "twg-error", op: operationName, error: firstError || "no-data" })
    );
    return {
      ok: false,
      error: firstError || "no-data",
      errorKind: errorKindOf(firstError, status),
      data: json?.data || null,
      ms: Date.now() - started,
    };
  }
}

// Reads a curated connection page by page (25 rows per page).
// `field` is the root field name in the query.
// `fallbackQuery` (optional) is a smaller selection on the same root field:
// if the Preview schema rejects the full selection as FieldUndefined, retry
// once with the minimal selection instead of forcing fields it does not have.
// Resolves to { ok, nodes, complete, degraded, errorKind }. complete=false
// means paging stopped early (maxPages) or a page failed — callers must say
// so. degraded=true means the minimal fallback selection was used, so some
// sub-fields (names, authors) may be missing from the nodes.
export async function twgAll(opName, query, variables, field, maxPages = 4, fallbackQuery = null) {
  const nodes = [];
  let after = null;
  let activeQuery = query;
  let degraded = false;

  for (let page = 0; page < maxPages; page++) {
    const r = await twg(opName, activeQuery, { ...variables, first: PAGE_SIZE, after });
    if (!r.ok) {
      if (
        fallbackQuery &&
        !degraded &&
        page === 0 &&
        r.errorKind === "field-unavailable"
      ) {
        activeQuery = fallbackQuery;
        degraded = true;
        page = -1; // restart paging with the minimal selection
        continue;
      }
      return { ok: nodes.length > 0, nodes, complete: false, degraded, errorKind: r.errorKind };
    }

    const conn = r.data?.[field];
    if (!conn || !Array.isArray(conn.edges)) {
      return { ok: false, nodes, complete: false, degraded, errorKind: "unreadable" };
    }

    for (const edge of conn.edges) {
      if (edge?.node) nodes.push(edge.node);
    }

    // A short page with hasNextPage still true is not the end — keep paging.
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) {
      return { ok: true, nodes, complete: true, degraded };
    }
    after = conn.pageInfo.endCursor;
  }

  return { ok: true, nodes, complete: false, degraded, errorKind: "stopped-after-max-pages" };
}

// Curated Teamwork Graph queries used by StaleSignal. Each query starts with
// `query OP`; twg() swaps in the real operation name before sending.
// Root fields and arguments are the documented curated catalog
// (developer.atlassian.com/platform/teamwork-graph/curated-queries/).
// Every query has a `*Minimal` fallback selecting only fields the object-type
// docs guarantee (`id`, plus `createdAt` for comments), used when the
// Preview schema rejects the richer selection.
export const Q = {
  // Teams a user belongs to. AtlassianTeam: id, displayName (documented).
  userTeams: `query OP($userId: ID!, $first: Int, $after: String) {
    atlassianUserInTeams(userId: $userId, first: $first, after: $after) {
      edges { node { ... on AtlassianTeam { id displayName } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  userTeamsMinimal: `query OP($userId: ID!, $first: Int, $after: String) {
    atlassianUserInTeams(userId: $userId, first: $first, after: $after) {
      edges { node { ... on AtlassianTeam { id } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,

  // Members of one team.
  teamMembers: `query OP($teamAri: ID!, $first: Int, $after: String) {
    atlassianTeamMembers(teamAri: $teamAri, first: $first, after: $after) {
      edges { node { ... on AtlassianUser { id accountId name } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  teamMembersMinimal: `query OP($teamAri: ID!, $first: Int, $after: String) {
    atlassianTeamMembers(teamAri: $teamAri, first: $first, after: $after) {
      edges { node { ... on AtlassianUser { id } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,

  // Comments on one work item since an ISO 8601 duration ago (e.g. "P90D").
  // JiraWorkItemComment: createdAt, author: User (documented).
  itemComments: `query OP($id: ID!, $since: String!, $first: Int, $after: String) {
    jiraWorkItemComments(id: $id, since: $since, first: $first, after: $after) {
      edges { node { ... on JiraWorkItemComment { createdAt author { name } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  itemCommentsMinimal: `query OP($id: ID!, $since: String!, $first: Int, $after: String) {
    jiraWorkItemComments(id: $id, since: $since, first: $first, after: $after) {
      edges { node { ... on JiraWorkItemComment { id createdAt } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,

  // Goals a work item is linked to. AtlassianGoal: name, url (documented).
  itemGoals: `query OP($id: ID!, $first: Int, $after: String) {
    jiraWorkItemGoals(id: $id, first: $first, after: $after) {
      edges { node { ... on AtlassianGoal { id name url } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  itemGoalsMinimal: `query OP($id: ID!, $first: Int, $after: String) {
    jiraWorkItemGoals(id: $id, first: $first, after: $after) {
      edges { node { ... on AtlassianGoal { id } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
};
