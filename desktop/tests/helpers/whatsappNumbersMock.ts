import type { Page } from "@playwright/test";

/**
 * Several WhatsApp numbers in the mock bridge. It wraps the relay mock that
 * `installWhatsAppMockBridge` already installed, so every older fixture keeps its single
 * number unless a spec opts in here.
 *
 * - `start: "five"` seeds the owner's five numbers: +27 61 534 0627 "Horizon Labs" (RED, paused
 *   by Meta) and four "Signal Story" numbers that are sending.
 * - `start: "one"` seeds only Horizon Labs. `othersIn` says where Meta shows the other four:
 *   `own-accounts` (the default, the owner's real layout) puts each in its OWN WhatsApp account,
 *   so the listing without an id shows only the connected number and the four ids must be
 *   looked up; `same-account` lists them all in the connected account; `other-account` puts them
 *   in one account that needs a lookup by id and an access key (`NUMBERS_GOOD_ACCESS_KEY`).
 * - `freshAccounts` makes the four new numbers wait for a payment method in Meta, as they do on
 *   the real accounts. `numberOverrides` changes single numbers by connection id.
 * - `endpointsMissing` makes `/api/whatsapp/numbers/*` answer 404 while the status still lists
 *   numbers. `oldRelay` is a relay from before this feature: no `numbers` in the status and
 *   404 on the new endpoints.
 */
export type WhatsAppNumbersMockOptions = {
  start: "five" | "one";
  othersIn?: "same-account" | "own-accounts" | "other-account";
  freshAccounts?: boolean;
  numberOverrides?: Record<string, Partial<MockNumberFields>>;
  endpointsMissing?: boolean;
  oldRelay?: boolean;
};

export const NUMBERS_HORIZON_WABA = "919123577651781";
export const NUMBERS_OTHER_WABA = "112233445566778";
export const NUMBERS_HIDDEN_WABA = "998877665544332";
export const NUMBERS_GOOD_ACCESS_KEY = "e2e-good-access-key";
/** The owner's four new numbers, each in its own account (SPEC addendum 1). */
export const NUMBERS_WABA_HORIZON_LAB = "1194652243121511";
export const NUMBERS_WABA_SIGNAL_AND_STORY = "4549488891980146";
export const NUMBERS_WABA_SIGNAL_STORY = "1706960850845982";
export const NUMBERS_WABA_BASHEER = "1533999798636956";
export const NUMBER_HORIZON = "+27 61 534 0627";
export const NUMBER_SIGNAL_1 = "+27 65 074 5377";
export const NUMBER_SIGNAL_2 = "+27 64 545 8994";
export const NUMBER_SIGNAL_3 = "+27 65 082 7230";
export const NUMBER_SIGNAL_4 = "+27 65 073 5194";
export const NUMBER_NOT_READY = "+27 60 123 4567";

type MockNumberFields = {
  connectionId: string;
  phoneNumberId: string;
  wabaId: string;
  displayPhoneNumber: string;
  verifiedName: string;
  quality: "GREEN" | "YELLOW" | "RED" | null;
  phoneStatus: string;
  sending: boolean;
  pauseReason: "owner" | "quality" | "meta" | "token" | "payment" | null;
  pauseDetail: string | null;
  newChatsSentToday: number;
  templatesApproved: number;
};
type MockNumber = MockNumberFields;

declare global {
  interface Window {
    __BUZZ_E2E_WHATSAPP_NUMBERS__?: {
      numbers: MockNumber[];
      calls: {
        available: Array<Record<string, unknown>>;
        add: Array<Record<string, unknown>>;
        remove: Array<Record<string, unknown>>;
      };
      /** Phone number ids the mock refuses to connect, to prove per-number errors. */
      failAdd: string[];
      /** Phone number ids whose template copy half fails (10 copied, 2 not). */
      failTemplateCopy: string[];
    };
  }
}

export async function installWhatsAppNumbersMock(
  page: Page,
  options: WhatsAppNumbersMockOptions,
): Promise<void> {
  await page.addInitScript(
    (seed) => {
      const base = window.__BUZZ_E2E_WHATSAPP__;
      if (!base) return;
      const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
      const horizon: MockNumber = {
        connectionId: "e2e-conn-horizon",
        phoneNumberId: "998947009973995",
        wabaId: seed.horizonWaba,
        displayPhoneNumber: seed.numbers.horizon,
        verifiedName: "Horizon Labs",
        quality: "RED",
        phoneStatus: "CONNECTED",
        sending: false,
        pauseReason: "meta",
        pauseDetail: "Meta paused this number. Its quality rating is Red.",
        newChatsSentToday: 0,
        templatesApproved: 12,
      };
      const own = seed.othersIn === "own-accounts";
      const signal = (
        index: number,
        displayPhoneNumber: string,
        today: number,
        wabaId: string,
        verifiedName: string,
      ): MockNumber => {
        const fresh = seed.freshAccounts;
        return {
          connectionId: `e2e-conn-signal-${index}`,
          phoneNumberId: `10000000000000${index}`,
          wabaId,
          displayPhoneNumber,
          verifiedName,
          quality: fresh ? null : "GREEN",
          phoneStatus: "CONNECTED",
          sending: !fresh,
          pauseReason: fresh ? "payment" : null,
          pauseDetail: fresh
            ? "Meta blocks this account until a payment method is added."
            : null,
          newChatsSentToday: fresh ? 0 : today,
          // A new account has no templates until Colony copies them.
          templatesApproved: seed.start === "five" ? 12 : 0,
        };
      };
      const sharedWaba =
        seed.othersIn === "other-account" ? seed.otherWaba : seed.horizonWaba;
      const others = [
        signal(
          1,
          seed.numbers.signal1,
          38,
          own ? seed.wabas.signalStory : sharedWaba,
          own ? "Signal Story" : "Signal Story",
        ),
        signal(
          2,
          seed.numbers.signal2,
          37,
          own ? seed.wabas.signalAndStory : sharedWaba,
          own ? "Signal and Story" : "Signal Story",
        ),
        signal(
          3,
          seed.numbers.signal3,
          36,
          own ? seed.wabas.horizonLab : sharedWaba,
          own ? "Horizon Lab" : "Signal Story",
        ),
        signal(
          4,
          seed.numbers.signal4,
          35,
          own ? seed.wabas.basheer : sharedWaba,
          own ? "Basheer" : "Signal Story",
        ),
      ];
      for (const entry of [horizon, ...others]) {
        Object.assign(entry, seed.numberOverrides[entry.connectionId] ?? {});
      }
      const notReady = {
        phoneNumberId: "100000000000099",
        displayPhoneNumber: seed.numbers.notReady,
        verifiedName: "Signal Story",
        quality: null,
        status: "PENDING",
        ready: false,
      };
      // Everything Meta shows, by account. `connectionId` is filled from what Colony has.
      const meta: Record<string, Array<Record<string, unknown>>> = {
        [seed.horizonWaba]: [
          horizon,
          ...(seed.othersIn === "same-account" ? others : []),
        ],
        [seed.otherWaba]:
          seed.othersIn === "other-account" ? [...others, notReady] : [],
      };
      if (own) {
        for (const entry of others) meta[entry.wabaId] = [entry];
      }
      const numbersState: NonNullable<Window["__BUZZ_E2E_WHATSAPP_NUMBERS__"]> =
        {
          numbers: seed.start === "five" ? [horizon, ...others] : [horizon],
          calls: { available: [], add: [], remove: [] },
          failAdd: [],
          failTemplateCopy: [],
        };
      window.__BUZZ_E2E_WHATSAPP_NUMBERS__ = numbersState;

      const fail = (message: string, status: number, code?: string) =>
        Object.assign(new Error(message), { status, code });
      const inColony = (phoneNumberId: string) =>
        numbersState.numbers.find(
          (item) => item.phoneNumberId === phoneNumberId,
        );
      const availableNumber = (entry: Record<string, unknown>) => {
        const have = inColony(String(entry.phoneNumberId));
        return {
          phoneNumberId: entry.phoneNumberId,
          displayPhoneNumber: entry.displayPhoneNumber,
          verifiedName: entry.verifiedName,
          quality: entry.quality ?? null,
          status: entry.phoneStatus ?? entry.status ?? "CONNECTED",
          ready: entry.ready === undefined ? true : entry.ready,
          connectionId: have?.connectionId ?? null,
        };
      };
      const account = (wabaId: string) => ({
        wabaId,
        numbers: (meta[wabaId] ?? []).map(availableNumber),
      });
      const connectedWabas = () => [
        ...new Set(numbersState.numbers.map((item) => item.wabaId)),
      ];
      const numberFor = (waId: string) => {
        const order = ["27725551188", "27821237135"];
        const preferred = order.includes(waId) ? 0 : undefined;
        const sendable = numbersState.numbers.filter(
          (item) => item.displayPhoneNumber !== seed.numbers.horizon,
        );
        const pool = sendable.length ? sendable : numbersState.numbers;
        if (!pool.length) return null;
        const index =
          preferred ??
          Math.abs(
            [...waId].reduce((total, char) => total + char.charCodeAt(0), 0),
          ) % pool.length;
        return pool[index] ?? null;
      };
      const withNumber = <T extends { waId?: unknown }>(contact: T) => {
        if (seed.oldRelay) return contact;
        const owner = numberFor(String(contact.waId));
        return {
          ...contact,
          numberId: owner?.connectionId ?? null,
          fromNumber: owner?.displayPhoneNumber ?? null,
        };
      };

      window.__BUZZ_E2E_WHATSAPP__ = async (request) => {
        const missing = seed.endpointsMissing || seed.oldRelay;
        if (request.action === "post") {
          const path = request.path ?? "";
          const body = request.body ?? {};
          if (path.startsWith("/api/whatsapp/numbers/")) {
            if (missing) throw fail("Not found", 404);
            if (path.endsWith("/available")) {
              numbersState.calls.available.push(clone(body));
              const wabaIds: string[] = Array.isArray(body.wabaIds)
                ? body.wabaIds.map(String)
                : typeof body.wabaId === "string"
                  ? [body.wabaId]
                  : [];
              if (wabaIds.length === 0) {
                return { accounts: connectedWabas().map(account) };
              }
              const ownVisible = Object.values(seed.wabas) as string[];
              for (const wabaId of wabaIds) {
                const visible =
                  connectedWabas().includes(wabaId) ||
                  (seed.othersIn === "own-accounts" &&
                    ownVisible.includes(wabaId)) ||
                  (wabaId === seed.otherWaba &&
                    seed.othersIn === "other-account" &&
                    body.accessToken === seed.goodAccessKey);
                if (!visible) {
                  throw fail(
                    "Graph refused that WhatsApp account.",
                    400,
                    "whatsapp_waba_not_visible",
                  );
                }
              }
              return { accounts: wabaIds.map(account) };
            }
            if (path.endsWith("/add")) {
              numbersState.calls.add.push(clone(body));
              const wabaId = String(body.wabaId ?? "");
              const ids = Array.isArray(body.phoneNumberIds)
                ? body.phoneNumberIds.map(String)
                : [];
              const results = ids.map((phoneNumberId) => {
                const entry = (meta[wabaId] ?? []).find(
                  (item) => item.phoneNumberId === phoneNumberId,
                );
                if (
                  !entry ||
                  entry.ready === false ||
                  numbersState.failAdd.includes(phoneNumberId)
                ) {
                  return {
                    phoneNumberId,
                    ok: false,
                    code: "whatsapp_number_not_connectable",
                    message:
                      "Meta would not connect this number. Finish its setup in Meta, then try again.",
                  };
                }
                const added = entry as unknown as MockNumber;
                // A new account has no templates: Colony copies the first number's.
                const copyHalfFails =
                  numbersState.failTemplateCopy.includes(phoneNumberId);
                const templatesCopied =
                  added.templatesApproved === 0 ? (copyHalfFails ? 10 : 12) : 0;
                const templatesFailed =
                  added.templatesApproved === 0 && copyHalfFails ? 2 : 0;
                if (!inColony(phoneNumberId)) {
                  added.templatesApproved += templatesCopied;
                  numbersState.numbers.push(added);
                }
                return {
                  phoneNumberId,
                  ok: true,
                  connectionId: added.connectionId,
                  templatesCopied,
                  templatesFailed,
                };
              });
              return { results };
            }
            if (path.endsWith("/remove")) {
              numbersState.calls.remove.push(clone(body));
              numbersState.numbers = numbersState.numbers.filter(
                (item) => item.connectionId !== body.connectionId,
              );
              return { ok: true };
            }
            throw fail("Not found", 404);
          }
          const result = (await base(request)) as Record<string, unknown>;
          if (path !== "/api/whatsapp/query") return result;
          switch (body.what) {
            case "status": {
              if (seed.oldRelay || result.connected !== true) return result;
              const list = numbersState.numbers;
              const first = list.find((item) => item.sending) ?? list[0];
              const total = list.reduce(
                (sum, item) => sum + item.newChatsSentToday,
                0,
              );
              return {
                ...result,
                connectionId: first?.connectionId ?? result.connectionId,
                displayPhoneNumber:
                  first?.displayPhoneNumber ?? result.displayPhoneNumber,
                verifiedName: first?.verifiedName ?? result.verifiedName,
                quality: first?.quality ?? null,
                dailyNewChatCap:
                  seed.start === "five" ? 500 : result.dailyNewChatCap,
                newChatsSentToday: total,
                sendingPaused:
                  result.sendingPaused === true ||
                  !list.some((item) => item.sending),
                numbers: clone(list).map((item) => {
                  const { phoneNumberId: _phone, ...rest } = item;
                  return rest;
                }),
              };
            }
            case "contacts":
            case "inbox":
              return {
                ...result,
                contacts: Array.isArray(result.contacts)
                  ? result.contacts.map(withNumber)
                  : result.contacts,
              };
            case "thread": {
              const thread = result as { contact?: { waId?: unknown } | null };
              return thread.contact
                ? { ...result, contact: withNumber(thread.contact) }
                : result;
            }
            default:
              return result;
          }
        }

        const outcome = await base(request);
        const body = request.body ?? {};
        if (request.kind === 47051 && typeof body.numberPause === "object") {
          const pause = body.numberPause as {
            connectionId?: unknown;
            paused?: unknown;
          };
          const target = numbersState.numbers.find(
            (item) => item.connectionId === pause.connectionId,
          );
          if (target && pause.paused === true) {
            target.sending = false;
            target.pauseReason = "owner";
            target.pauseDetail = null;
          } else if (target && pause.paused === false) {
            if (target.pauseReason === "owner") {
              target.sending = true;
              target.pauseReason = null;
            }
          }
        }
        return outcome;
      };
    },
    {
      start: options.start,
      othersIn: options.othersIn ?? "own-accounts",
      endpointsMissing: options.endpointsMissing === true,
      oldRelay: options.oldRelay === true,
      horizonWaba: NUMBERS_HORIZON_WABA,
      otherWaba: NUMBERS_OTHER_WABA,
      goodAccessKey: NUMBERS_GOOD_ACCESS_KEY,
      wabas: {
        horizonLab: NUMBERS_WABA_HORIZON_LAB,
        signalAndStory: NUMBERS_WABA_SIGNAL_AND_STORY,
        signalStory: NUMBERS_WABA_SIGNAL_STORY,
        basheer: NUMBERS_WABA_BASHEER,
      },
      freshAccounts: options.freshAccounts === true,
      numberOverrides: options.numberOverrides ?? {},
      numbers: {
        horizon: NUMBER_HORIZON,
        signal1: NUMBER_SIGNAL_1,
        signal2: NUMBER_SIGNAL_2,
        signal3: NUMBER_SIGNAL_3,
        signal4: NUMBER_SIGNAL_4,
        notReady: NUMBER_NOT_READY,
      },
    },
  );
}
