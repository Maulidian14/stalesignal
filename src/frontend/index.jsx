// StaleSignal Jira project page (Forge UI Kit).
// Lists this project's stale work items with days idle and stall reasons,
// a per-member summary, and a Nudge button per item. Nudging posts a real
// comment, so it always goes through an explicit confirmation modal first;
// the resolver/backend also refuse to write without confirm=true.

import React, { useCallback, useEffect, useState } from "react";
import ForgeReconciler, {
  Button,
  Heading,
  Inline,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Spinner,
  Stack,
  Text,
} from "@forge/react";
import { invoke } from "@forge/bridge";

const DAY_OPTIONS = [1, 7, 14, 30];

const App = () => {
  const [daysStale, setDaysStale] = useState(14);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [pendingNudge, setPendingNudge] = useState(null); // item awaiting confirmation
  const [nudging, setNudging] = useState(false);
  const [nudgeResults, setNudgeResults] = useState({}); // issueKey -> { ok, text }

  const load = useCallback(async (days) => {
    setLoading(true);
    setLoadError(null);
    try {
      const result = await invoke("getProjectStale", { daysStale: days });
      setData(result);
    } catch (e) {
      setLoadError("StaleSignal could not load stale items for this project. Please refresh the page.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(daysStale);
  }, [daysStale, load]);

  const confirmNudge = async () => {
    if (!pendingNudge) return;
    const item = pendingNudge;
    setNudging(true);
    try {
      const result = await invoke("nudgeStaleIssue", { issueKey: item.key, confirm: true });
      setNudgeResults((prev) => ({
        ...prev,
        [item.key]: result?.nudged
          ? { ok: true, text: result.message || `Reminder comment posted on ${item.key}.` }
          : { ok: false, text: result?.error || `The nudge for ${item.key} was not sent.` },
      }));
    } catch (e) {
      setNudgeResults((prev) => ({
        ...prev,
        [item.key]: { ok: false, text: `The nudge for ${item.key} could not be sent. Nothing was written.` },
      }));
    } finally {
      setNudging(false);
      setPendingNudge(null);
    }
  };

  const items = data?.items || [];
  const members = data?.members || [];
  const notes = data?.notes || [];

  return (
    <Stack space="space.200">
      <Heading as="h1">StaleSignal</Heading>
      <Text>
        Work in {data?.project || "this project"} that has gone quiet — why it stalled, who owns it,
        and a one-click nudge when you decide it needs one.
      </Text>

      <Inline space="space.100" alignBlock="center">
        <Text>Stale after:</Text>
        {DAY_OPTIONS.map((d) => (
          <Button
            key={d}
            appearance={d === daysStale ? "primary" : "default"}
            onClick={() => setDaysStale(d)}
          >
            {d} day{d === 1 ? "" : "s"}
          </Button>
        ))}
        <Button onClick={() => load(daysStale)}>Refresh</Button>
      </Inline>

      {loading && (
        <Inline space="space.100" alignBlock="center">
          <Spinner />
          <Text>Scanning for stale work…</Text>
        </Inline>
      )}

      {!loading && loadError && (
        <SectionMessage appearance="error" title="Could not load">
          <Text>{loadError}</Text>
        </SectionMessage>
      )}

      {!loading && !loadError && data?.error && (
        <SectionMessage appearance="warning" title="Nothing to show yet">
          <Text>{data.error}</Text>
        </SectionMessage>
      )}

      {!loading && !loadError && !data?.error && (
        <Stack space="space.200">
          <Heading as="h2">
            {items.length} stale item{items.length === 1 ? "" : "s"} (not updated for {daysStale}+ days)
          </Heading>

          {notes.map((note) => (
            <SectionMessage key={note} appearance="information">
              <Text>{note}</Text>
            </SectionMessage>
          ))}

          {items.length === 0 && (
            <Text>Nothing is stale in this project at this threshold. Try a shorter window.</Text>
          )}

          {items.map((item) => (
            <Stack key={item.key} space="space.050">
              <Inline space="space.100" alignBlock="center">
                <Lozenge appearance={item.daysSinceUpdate >= 30 ? "removed" : "moved"}>
                  {item.daysSinceUpdate}d idle
                </Lozenge>
                <Text>
                  {item.key} — {item.summary}
                </Text>
                <Button onClick={() => setPendingNudge(item)}>Nudge</Button>
              </Inline>
              <Text>
                {item.status || "Open"} · Owner: {item.assignee || "nobody"} ·{" "}
                {item.reasons.map((r) => r.detail).join(" ")}
              </Text>
              {nudgeResults[item.key] && (
                <SectionMessage appearance={nudgeResults[item.key].ok ? "success" : "error"}>
                  <Text>{nudgeResults[item.key].text}</Text>
                </SectionMessage>
              )}
            </Stack>
          ))}

          {members.length > 0 && (
            <Stack space="space.100">
              <Heading as="h2">Stale work by member</Heading>
              {members.map((member) => (
                <Text key={member.name}>
                  {member.name}: {member.staleCount} stale item{member.staleCount === 1 ? "" : "s"},
                  stalest {member.stalestDays} day{member.stalestDays === 1 ? "" : "s"} idle (
                  {member.keys.join(", ")})
                </Text>
              ))}
            </Stack>
          )}
        </Stack>
      )}

      <ModalTransition>
        {pendingNudge && (
          <Modal onClose={() => !nudging && setPendingNudge(null)}>
            <ModalHeader>
              <ModalTitle>Nudge {pendingNudge.key}?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>
                  This posts a public reminder comment on {pendingNudge.key} ("{pendingNudge.summary}"),
                  idle for {pendingNudge.daysSinceUpdate} day(s)
                  {pendingNudge.assignee
                    ? `, mentioning ${pendingNudge.assignee}`
                    : " (no assignee to mention)"}
                  .
                </Text>
                <Text>Nothing is sent until you confirm.</Text>
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button onClick={() => setPendingNudge(null)} isDisabled={nudging}>
                Cancel
              </Button>
              <Button appearance="primary" onClick={confirmNudge} isDisabled={nudging}>
                {nudging ? "Posting…" : "Post reminder comment"}
              </Button>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
