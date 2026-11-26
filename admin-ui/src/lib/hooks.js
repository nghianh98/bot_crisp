// Loading per-month data for a page.
import { useEffect, useState } from "react";
import { api } from "./api.js";
import { loadAn, loadLog, set, useStore } from "./store.js";
import { fail } from "./toast.js";

/*
 * A month counted partly before the bot recorded "a person on the team replied" (peoplePending): the server re-reads those
 * chats in Crisp, a batch per call, until none is left. The numbers on the page update as it goes. It runs once per month.
 */
const counting = new Set();
async function countPeople(month) {
  if (counting.has(month)) return;
  counting.add(month);
  try {
    for (let i = 0; i < 40; i++) {
      const a = await api("/api/analytics", { op: "people", month });
      set((s) => ({ an: { ...s.an, [month]: a } }));
      if (!a.more) break;
    }
  } catch {
    // Crisp can't be read right now: the page keeps the numbers it has and tries again the next time it opens
  } finally {
    counting.delete(month);
  }
}

/**
 * Numbers of one month. → { data, done }: done turns true when loading finished, even if it failed
 * (quiet: a failure isn't shown; the page draws without numbers).
 */
export function useAnalytics(month, { quiet = false } = {}) {
  const { an } = useStore();
  const [failed, setFailed] = useState(null);
  useEffect(() => {
    let live = true;
    loadAn(month)
      .then((a) => {
        if (a?.peoplePending) countPeople(month);
      })
      .catch((e) => {
        if (!live) return;
        setFailed(month);
        if (!quiet) fail(e);
      });
    return () => {
      live = false;
    };
  }, [month]);
  return { data: an[month] || null, done: !!an[month] || failed === month };
}

/** Bot replies logged in one month (oldest first), or null while loading */
export function useLog(month) {
  const { log } = useStore();
  useEffect(() => {
    loadLog(month).catch(fail);
  }, [month]);
  return log[month] || null;
}
