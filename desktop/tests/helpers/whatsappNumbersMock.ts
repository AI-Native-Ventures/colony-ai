import type { Page } from "@playwright/test";

/**
 * Several WhatsApp numbers in the mock bridge. It wraps the relay mock that
 * `installWhatsAppMockBridge` already installed, so every older fixture keeps its single
 * number unless a spec opts in here.
 *
 * - `start: "five"` seeds the owner's five numbers: +27 61 534 0627 "Horizon Labs" (RED, paused
 *   by Meta) and four "Signal Story" numbers that are sending.
 * - `start: "one"` seeds only Horizon Labs. `othersIn` says where Meta shows the other four:
 *   in the same WhatsApp account, or only in another account that needs a lookup by id (and an
 *   access key, `GOOD_ACCESS_KEY`).
 * - `endpointsMissing` makes `/api/whatsapp/numbers/*` answer 404 while the status still lists
 *   numbers. `oldRelay` is a relay from before this feature: no `numbers` in the status and
 *   404 on the new endpoints.
 */
export type WhatsAppNumbersMockOptions = {
  start: "five" | "one";
  othersIn?: "same-account" | "other-account";
  endpointsMissing?: boolean;
  oldRelay?: boolean;
};

export const NUMBERS_HORIZON_WABA = "919123577651781";
export const NUMBERS_OTHER_WABA = "112233445566778";
export const NUMBERS_HIDDEN_WABA = "998877665544332";
export const NUMBERS_GOOD_ACCESS_KEY = "e2e-good-access-key";
export const NUMBER_HORIZON = "+27 61 534 0627";
export const NUMBER_SIGNAL_1 = "+27 65 074 5377";
export const NUMBER_SIGNAL_2 = "+27 64 545 8994";
export const NUMBER_SIGNAL_3 = "+27 65 082 7230";
export const NUMBER_SIGNAL_4 = "+27 65 073 5194";
export const NUMBER_NOT_READY = "+27 60 123 4567";

type MockNumber = {
  connectionId: string;
  phoneNumberId: string;
  wabaId: string;
  displayPhoneNumber: string;
  verifiedName: string;
  quality: "GREEN" | "YELLOW" | "RED" | null;
  phoneStatus: string;
  sending: boolean;
  pauseReason: "owner" | "quality" | "meta" | "token" | null;
  pauseDetail: string | null;
  newChatsSentToday: number;
};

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
      };
      const signal = (
        index: number,
        displayPhoneNumber: string,
        today: number,
        wabaId: string,
      ): MockNumber => ({
        connectionId: `e2e-conn-signal-${index}`,
        phoneNumberId: `10000000000000${index}`,
        wabaId,
        displayPhoneNumber,
        verifiedName: "Signal Story",
        quality: "GREEN",
        phoneStatus: "CONNECTED",
        sending: true,
        pauseReason: null,
        pauseDetail: null,
        newChatsSentToday: today,
      });
      const signalWaba =
        seed.othersIn === "other-account" ? seed.otherWaba : seed.horizonWaba;
      const others = [
        signal(1, seed.numbers.signal1, 38, signalWaba),
        signal(2, seed.numbers.signal2, 37, signalWaba),
        signal(3, seed.numbers.signal3, 36, signalWaba),
        signal(4, seed.numbers.signal4, 35, signalWaba),
      ];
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
          ...(seed.othersIn === "other-account" ? [] : others),
        ],
        [seed.otherWaba]:
          seed.othersIn === "other-account" ? [...others, notReady] : [],
      };
      const numbersState: NonNullable<Window["__BUZZ_E2E_WHATSAPP_NUMBERS__"]> =
        {
          numbers: seed.start === "five" ? [horizon, ...others] : [horizon],
          calls: { available: [], add: [], remove: [] },
          failAdd: [],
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
              const wabaId = typeof body.wabaId === "string" ? body.wabaId : "";
              if (!wabaId) {
                return { accounts: connectedWabas().map(account) };
              }
              const connected = connectedWabas().includes(wabaId);
              const visibleWithKey =
                wabaId === seed.otherWaba &&
                seed.othersIn === "other-account" &&
                body.accessToken === seed.goodAccessKey;
              if (!connected && !visibleWithKey) {
                throw fail(
                  "Graph refused that WhatsApp account.",
                  400,
                  "whatsapp_waba_not_visible",
                );
              }
              return { accounts: [account(wabaId)] };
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
                if (!inColony(phoneNumberId)) {
                  numbersState.numbers.push(entry as unknown as MockNumber);
                }
                return {
                  phoneNumberId,
                  ok: true,
                  connectionId: (entry as unknown as MockNumber).connectionId,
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
      othersIn: options.othersIn ?? "same-account",
      endpointsMissing: options.endpointsMissing === true,
      oldRelay: options.oldRelay === true,
      horizonWaba: NUMBERS_HORIZON_WABA,
      otherWaba: NUMBERS_OTHER_WABA,
      goodAccessKey: NUMBERS_GOOD_ACCESS_KEY,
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
