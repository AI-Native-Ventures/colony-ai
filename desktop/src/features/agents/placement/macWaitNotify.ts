import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useIdentityQuery } from "@/shared/api/hooks";
import { relayClient } from "@/shared/api/relayClient";
import { signRelayEvent } from "@/shared/api/tauri";
import type { RelayEvent } from "@/shared/api/types";
import { KIND_MAC_WAIT_PREFS } from "@/shared/constants/kinds";
import { normalizePubkey } from "@/shared/lib/pubkey";

/**
 * "Notify me" on a waiting task (contract U7a). One owner-signed addressable
 * event per task (`d` = the wait id), `{"v":1,"notify":bool}`. No event means
 * notify on. Every device reads the newest one, so the choice follows the
 * person; the harness reads it when the task finishes to decide whether the
 * result message notifies.
 */
export function buildMacWaitPrefsEvent(input: {
  waitId: string;
  agent: string;
  notify: boolean;
}) {
  const agent = input.agent.toLowerCase();
  return {
    kind: KIND_MAC_WAIT_PREFS,
    content: JSON.stringify({ v: 1, notify: input.notify }),
    tags: [
      ["d", input.waitId],
      ["p", agent],
      ["agent", agent],
    ],
  };
}

/** The current choice: the newest valid owner event for the wait, else on. */
export function readMacWaitNotify(
  events: ReadonlyArray<
    Pick<RelayEvent, "pubkey" | "created_at" | "content" | "tags">
  >,
  ownerPubkey: string,
  waitId: string,
): boolean {
  let newest: { at: number; notify: boolean } | null = null;
  for (const event of events) {
    if (normalizePubkey(event.pubkey) !== normalizePubkey(ownerPubkey)) {
      continue;
    }
    if (!event.tags.some((tag) => tag[0] === "d" && tag[1] === waitId)) {
      continue;
    }
    let notify: boolean;
    try {
      const body = JSON.parse(event.content) as {
        v?: unknown;
        notify?: unknown;
      };
      if (body.v !== 1 || typeof body.notify !== "boolean") continue;
      notify = body.notify;
    } catch {
      continue;
    }
    if (!newest || event.created_at >= newest.at) {
      newest = { at: event.created_at, notify };
    }
  }
  return newest ? newest.notify : true;
}

export type MacWaitNotifyDeps = {
  sign: (input: {
    kind: number;
    content: string;
    tags: string[][];
  }) => Promise<RelayEvent>;
  publish: (event: RelayEvent) => Promise<unknown>;
};

export function createMacWaitNotifyPublisher(deps: MacWaitNotifyDeps) {
  return async function publish(
    input: Parameters<typeof buildMacWaitPrefsEvent>[0],
  ): Promise<void> {
    await deps.publish(await deps.sign(buildMacWaitPrefsEvent(input)));
  };
}

const publishMacWaitPrefs = createMacWaitNotifyPublisher({
  sign: signRelayEvent,
  publish: (event) =>
    relayClient.publishEvent(
      event,
      "Timed out saving your choice.",
      "Failed to save your choice.",
    ),
});

/** Notify me for one waiting task: the value and the way to flip it. */
export function useMacWaitNotify(
  waitId: string | null,
  agent: string,
): { notify: boolean; toggle: () => void; error: boolean } {
  const queryClient = useQueryClient();
  const owner = useIdentityQuery().data?.pubkey ?? null;
  const key = ["mac-wait-notify", waitId, owner] as const;
  const query = useQuery({
    enabled: Boolean(waitId && owner),
    queryKey: key,
    queryFn: async () =>
      readMacWaitNotify(
        await relayClient.fetchEvents({
          kinds: [KIND_MAC_WAIT_PREFS],
          authors: [owner as string],
          "#d": [waitId as string],
          limit: 20,
        }),
        owner as string,
        waitId as string,
      ),
    // Another device may flip it: read again now and then.
    refetchInterval: 20_000,
    staleTime: 5_000,
  });
  const notify = query.data ?? true;
  const mutation = useMutation({
    mutationFn: async (next: boolean) => {
      if (!waitId) return;
      await publishMacWaitPrefs({ waitId, agent, notify: next });
    },
    onMutate: (next) => {
      queryClient.setQueryData(key, next);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: key });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  return {
    notify,
    toggle: () => {
      if (!waitId || mutation.isPending) return;
      mutation.mutate(!notify);
    },
    error: mutation.isError,
  };
}
