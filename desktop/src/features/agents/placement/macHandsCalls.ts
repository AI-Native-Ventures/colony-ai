/**
 * Which agents are using this Mac right now, from the native host's call
 * events. Calls for one agent queue on the Mac, so each agent has a count:
 * the banner stays up until its last call ends.
 */
export type MacHandsActivity = {
  agent: string;
  summary: string;
  running: number;
};

export type MacHandsCallEvent =
  | { type: "started"; agent: string; summary: string }
  | { type: "ended"; agent: string };

function normalize(agent: string): string {
  return agent.trim().toLowerCase();
}

/** Applies one event; the list keeps the order agents started in. */
export function reduceMacHandsCalls(
  state: readonly MacHandsActivity[],
  event: MacHandsCallEvent,
): MacHandsActivity[] {
  const agent = normalize(event.agent);
  if (!agent) return [...state];
  const index = state.findIndex((item) => item.agent === agent);
  if (event.type === "started") {
    if (index === -1) {
      return [...state, { agent, summary: event.summary, running: 1 }];
    }
    return state.map((item, position) =>
      position === index
        ? { ...item, summary: event.summary, running: item.running + 1 }
        : item,
    );
  }
  if (index === -1) return [...state];
  const running = state[index].running - 1;
  if (running <= 0) return state.filter((_, position) => position !== index);
  return state.map((item, position) =>
    position === index ? { ...item, running } : item,
  );
}
