import * as React from "react";

/**
 * What this device remembers about one waiting task's card: whether the person
 * wants to be told when it is done ("Notify me", on by default) and whether
 * they sent it away ("Cancel"). Device-local and best effort: the card works
 * with no storage at all (a private window, blocked site data).
 */
export type MacWaitPrefs = { notify: boolean; dismissed: boolean };

const DEFAULT_PREFS: MacWaitPrefs = { notify: true, dismissed: false };
const STORAGE_PREFIX = "colony.macWait.";

function storageKey(waitKey: string) {
  return `${STORAGE_PREFIX}${waitKey}`;
}

export function readMacWaitPrefs(waitKey: string): MacWaitPrefs {
  try {
    const raw = window.localStorage.getItem(storageKey(waitKey));
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<MacWaitPrefs>;
    return {
      notify: parsed.notify !== false,
      dismissed: parsed.dismissed === true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function writeMacWaitPrefs(waitKey: string, prefs: MacWaitPrefs) {
  try {
    window.localStorage.setItem(storageKey(waitKey), JSON.stringify(prefs));
  } catch {
    // Not remembered; the card still reflects this session.
  }
}

/** The prefs of one waiting task and the two things the card can change. */
export function useMacWaitPrefs(waitKey: string | null) {
  const [prefs, setPrefs] = React.useState<MacWaitPrefs>(() =>
    waitKey ? readMacWaitPrefs(waitKey) : DEFAULT_PREFS,
  );
  // A prefs value belongs to the task it was read for.
  React.useEffect(() => {
    setPrefs(waitKey ? readMacWaitPrefs(waitKey) : DEFAULT_PREFS);
  }, [waitKey]);

  const update = React.useCallback(
    (change: Partial<MacWaitPrefs>) => {
      if (!waitKey) return;
      setPrefs((current) => {
        const next = { ...current, ...change };
        writeMacWaitPrefs(waitKey, next);
        return next;
      });
    },
    [waitKey],
  );
  return {
    prefs,
    toggleNotify: React.useCallback(
      () => update({ notify: !prefs.notify }),
      [prefs.notify, update],
    ),
    dismiss: React.useCallback(() => update({ dismissed: true }), [update]),
  };
}
