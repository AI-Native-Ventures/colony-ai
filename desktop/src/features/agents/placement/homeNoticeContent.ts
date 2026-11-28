import {
  CANCEL_ACTION,
  DONE_TITLE,
  FREE_AI_BUSY_MESSAGE,
  MAC_OFF_ACTION,
  MOVE_TO_MAC_ACTION,
  NEEDS_MAC_PROMISE,
  NEEDS_MAC_TITLE,
  NOTIFY_ME_ACTION,
  OUT_OF_CREDIT_MESSAGE,
  TOP_UP_ACTION,
  TRY_AGAIN_ACTION,
  macOffMessage,
  startFailureMessage,
} from "./placementCopy";
import type { HomeNoticeKind } from "./homeNoticeModel";

export type HomeNoticeAction = {
  label: string;
  onClick: () => void;
  primary?: boolean;
  /** A toggle: whether it is on now (Notify me). */
  pressed?: boolean;
};

/** What the "Needs your Mac" and Done cards say, from the agent's notice. */
export type MacWaitCardInput = {
  /** What the agent needs, or what it finished. */
  text: string;
  /** The person asked to be told when it is done (default on). */
  notifyOn: boolean;
};

/** The text and actions of one card, from the exact copy. */
export function homeNoticeContent(
  kind: HomeNoticeKind,
  name: string,
  handlers: {
    moveToCloud: () => void;
    moveToMac: () => void;
    retry: () => void;
    topUp: () => void;
    notifyMe?: () => void;
    cancelWait?: () => void;
  },
  macWait?: MacWaitCardInput,
): { message: string; actions: HomeNoticeAction[]; title?: string } {
  switch (kind) {
    case "needsMac": {
      const need = (macWait?.text ?? "").trim();
      return {
        title: NEEDS_MAC_TITLE,
        message: need.includes(NEEDS_MAC_PROMISE)
          ? need
          : need
            ? `${need} ${NEEDS_MAC_PROMISE}`
            : NEEDS_MAC_PROMISE,
        actions: [
          {
            label: NOTIFY_ME_ACTION,
            onClick: handlers.notifyMe ?? (() => undefined),
            primary: true,
            pressed: macWait?.notifyOn ?? true,
          },
          {
            label: CANCEL_ACTION,
            onClick: handlers.cancelWait ?? (() => undefined),
          },
        ],
      };
    }
    case "needsMacDone":
      return {
        title: DONE_TITLE,
        message: (macWait?.text ?? "").trim(),
        actions: [],
      };
    case "macOff":
      return {
        message: macOffMessage(name),
        actions: [
          {
            label: MAC_OFF_ACTION,
            onClick: handlers.moveToCloud,
            primary: true,
          },
        ],
      };
    case "outOfCredit":
      return {
        message: OUT_OF_CREDIT_MESSAGE,
        actions: [
          { label: TOP_UP_ACTION, onClick: handlers.topUp, primary: true },
          { label: MOVE_TO_MAC_ACTION, onClick: handlers.moveToMac },
        ],
      };
    case "freeAiBusy":
      return {
        message: FREE_AI_BUSY_MESSAGE,
        actions: [
          { label: TOP_UP_ACTION, onClick: handlers.topUp, primary: true },
          { label: MOVE_TO_MAC_ACTION, onClick: handlers.moveToMac },
        ],
      };
    case "startFailure":
      return {
        message: startFailureMessage(name),
        actions: [
          { label: TRY_AGAIN_ACTION, onClick: handlers.retry, primary: true },
          { label: MOVE_TO_MAC_ACTION, onClick: handlers.moveToMac },
        ],
      };
  }
}
