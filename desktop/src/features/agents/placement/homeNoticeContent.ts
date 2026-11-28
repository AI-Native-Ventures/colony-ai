import {
  CANCELLED_TITLE,
  CANCEL_ACTION,
  DONE_TITLE,
  FREE_AI_BUSY_MESSAGE,
  MAC_OFF_ACTION,
  MOVE_TO_MAC_ACTION,
  NEEDS_MAC_PROMISE,
  NOTIFY_ME_ACTION,
  NEEDS_MAC_TITLE,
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
  disabled?: boolean;
  /** A toggle: whether it is on now (Notify me). */
  pressed?: boolean;
};

/** What the "Needs your Mac" and Done cards say, from the agent's notice. */
export type MacWaitCardInput = {
  /** What the agent needs, or what it finished. */
  text: string;
  /** Cancel was sent and the card has not changed yet. */
  cancelling?: boolean;
  /** The notice names its waiting task, so Cancel can say which. */
  canCancel?: boolean;
  /** Notify me is on (the default). */
  notifyOn?: boolean;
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
    cancelWait?: () => void;
    notifyMe?: () => void;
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
        // Notify me is the person's choice for the result message (U7a);
        // Cancel is an owner message (U1).
        actions: macWait?.canCancel
          ? [
              {
                label: NOTIFY_ME_ACTION,
                onClick: handlers.notifyMe ?? (() => undefined),
                primary: true,
                pressed: macWait.notifyOn ?? true,
              },
              {
                label: CANCEL_ACTION,
                onClick: handlers.cancelWait ?? (() => undefined),
                disabled: macWait.cancelling ?? false,
              },
            ]
          : [],
      };
    }
    case "needsMacCancelled":
      return {
        title: CANCELLED_TITLE,
        message: (macWait?.text ?? "").trim(),
        actions: [],
      };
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
