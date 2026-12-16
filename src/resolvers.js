// Resolver for the StaleSignal Jira project page (jira:projectPage).
// The frontend (src/frontend/index.jsx) invokes these two functions; all
// Jira / Teamwork Graph calls happen here in the backend, as the user.

import ResolverModule from "@forge/resolver";
import { getProjectStaleData, nudgeStaleIssue } from "./index.js";

// @forge/resolver is CommonJS; normalize the default export so this loads
// both under Forge's bundler and plain Node ESM (tests).
const Resolver = ResolverModule.default || ResolverModule;

const resolver = new Resolver();

// Project key comes from the extension context Jira gives the project page;
// the frontend never has to guess which project it is in.
const projectKeyOf = (context) =>
  context?.extension?.project?.key || context?.extension?.projectKey || null;

resolver.define("getProjectStale", async (req) => {
  return getProjectStaleData({
    projectKey: req.payload?.projectKey || projectKeyOf(req.context),
    daysStale: req.payload?.daysStale,
    context: {
      cloudId: req.context?.cloudId,
      accountId: req.context?.accountId,
    },
  });
});

// The page only calls this after its confirmation modal, and it still passes
// confirm explicitly — nudgeStaleIssue refuses to write without it.
resolver.define("nudgeStaleIssue", async (req) => {
  return nudgeStaleIssue({
    issueKey: req.payload?.issueKey,
    confirm: req.payload?.confirm === true,
    message: req.payload?.message,
    context: {
      cloudId: req.context?.cloudId,
      accountId: req.context?.accountId,
    },
  });
});

export const handler = resolver.getDefinitions();
