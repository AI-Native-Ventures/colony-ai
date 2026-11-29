import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2 } from "lucide-react";

import { Button } from "@/shared/ui/button";
import { Checkbox } from "@/shared/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/shared/ui/dialog";
import {
  addWhatsAppNumbers,
  loadAvailableWhatsAppNumbers,
} from "./whatsappNumbersApi";
import {
  whatsappAccountLookupMessage,
  type WhatsAppAvailableAccount,
  type WhatsAppAvailableNumber,
} from "./whatsappNumbers";
import {
  useWhatsAppRelayUrl,
  whatsappOutreachQueryKeys,
} from "./whatsappOutreachQueries";
import {
  isWhatsAppEndpointMissing,
  relayErrorDetails,
} from "./whatsappRelayError";
import "./whatsappNumbers.css";

type Row = Readonly<{
  wabaId: string;
  number: WhatsAppAvailableNumber;
}>;

function rowKey(row: Row): string {
  return `${row.wabaId}:${row.number.phoneNumberId}`;
}

function rowsOf(accounts: readonly WhatsAppAvailableAccount[]): Row[] {
  return accounts.flatMap((account) =>
    account.numbers.map((number) => ({ wabaId: account.wabaId, number })),
  );
}

/** A number can be picked when it is ready in Meta and not yet in Colony. */
function pickable(row: Row): boolean {
  return row.number.ready && row.number.connectionId === null;
}

/** Numbers to pick first, then those already in Colony, then those not ready in Meta. */
function byPickOrder(
  numbers: readonly WhatsAppAvailableNumber[],
): WhatsAppAvailableNumber[] {
  const rank = (number: WhatsAppAvailableNumber) =>
    number.connectionId !== null ? 1 : number.ready ? 0 : 2;
  return [...numbers].sort((left, right) => rank(left) - rank(right));
}

function connectLabel(count: number): string {
  return count === 1 ? "Connect 1 number" : `Connect ${count} numbers`;
}

function NumberChoice({
  checked,
  connected,
  error,
  onToggle,
  row,
}: {
  checked: boolean;
  /** Connected a moment ago by this dialog; the list is not read again until it closes. */
  connected: boolean;
  error: string | undefined;
  onToggle: () => void;
  row: Row;
}) {
  const { number } = row;
  const inColony = number.connectionId !== null || connected;
  const disabled = !pickable(row) || connected;
  const id = `wa-add-${row.wabaId}-${number.phoneNumberId}`;
  const noteId = `${id}-note`;
  const errorId = `${id}-error`;
  const note = inColony
    ? "In Colony"
    : !number.ready
      ? "Finish setup in Meta"
      : null;
  return (
    <li
      className="c3wa-add-row"
      data-testid={`whatsapp-add-row-${number.phoneNumberId}`}
    >
      <Checkbox
        aria-describedby={error ? errorId : note ? noteId : undefined}
        checked={inColony || checked}
        disabled={disabled}
        id={id}
        onCheckedChange={onToggle}
      />
      <label className="c3wa-add-label" htmlFor={id}>
        <span aria-hidden="true" className="c3wa-number-mark">
          {(number.verifiedName ?? "W").trim().charAt(0).toLocaleUpperCase() ||
            "W"}
        </span>
        <span className="c3wa-number-copy">
          <strong>{number.displayPhoneNumber}</strong>
          <span>{number.verifiedName ?? "WhatsApp Business"}</span>
        </span>
      </label>
      {note ? (
        <span className="c3wa-add-note" id={noteId}>
          {note}
        </span>
      ) : null}
      {error ? (
        <p
          className="c3wa-add-error"
          data-testid={`whatsapp-add-error-${number.phoneNumberId}`}
          id={errorId}
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </li>
  );
}

/**
 * Adds numbers from Meta. It lists what Meta shows for the accounts Colony already uses,
 * ticks the ready ones, and can look up another WhatsApp account by its id. Each number
 * connects or fails on its own, with the reason shown on its row.
 */
export function WhatsAppAddNumbersDialog({
  onClose,
  onEndpointMissing,
  onSuccess,
}: {
  onClose: () => void;
  /** The relay answered 404: it cannot add numbers. */
  onEndpointMissing: () => void;
  onSuccess: (message: string) => void;
}) {
  const relayUrl = useWhatsAppRelayUrl();
  const queryClient = useQueryClient();
  const availableQuery = useQuery({
    enabled: relayUrl !== null,
    gcTime: 0,
    queryFn: async () => {
      if (!relayUrl) throw new Error("The active community relay is missing.");
      return loadAvailableWhatsAppNumbers(relayUrl);
    },
    queryKey: [...whatsappOutreachQueryKeys.all, relayUrl, "available-numbers"],
    retry: false,
    staleTime: 0,
  });
  const [extraAccounts, setExtraAccounts] = React.useState<
    readonly WhatsAppAvailableAccount[]
  >([]);
  /** Keys the person changed from the default. A ready number starts ticked. */
  const [overrides, setOverrides] = React.useState<
    ReadonlyMap<string, boolean>
  >(new Map());
  const [rowErrors, setRowErrors] = React.useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [connectedKeys, setConnectedKeys] = React.useState<ReadonlySet<string>>(
    new Set(),
  );
  const [showOther, setShowOther] = React.useState(false);
  const [wabaDraft, setWabaDraft] = React.useState("");
  const [keyDraft, setKeyDraft] = React.useState("");
  const [lookupBusy, setLookupBusy] = React.useState(false);
  const [lookupError, setLookupError] = React.useState("");
  const [connecting, setConnecting] = React.useState(false);
  const [formError, setFormError] = React.useState("");
  /** Access keys typed for another account. Held here only until the dialog closes. */
  const accountKeys = React.useRef(new Map<string, string>());

  React.useEffect(() => {
    if (isWhatsAppEndpointMissing(availableQuery.error)) onEndpointMissing();
  }, [availableQuery.error, onEndpointMissing]);

  React.useEffect(
    () => () => {
      accountKeys.current.clear();
    },
    [],
  );

  const accounts = React.useMemo(() => {
    const merged = new Map<string, WhatsAppAvailableAccount>();
    for (const account of [...(availableQuery.data ?? []), ...extraAccounts]) {
      merged.set(account.wabaId, account);
    }
    return [...merged.values()];
  }, [availableQuery.data, extraAccounts]);
  const rows = React.useMemo(() => rowsOf(accounts), [accounts]);

  function isChecked(row: Row): boolean {
    if (!pickable(row) || connectedKeys.has(rowKey(row))) return false;
    return overrides.get(rowKey(row)) ?? true;
  }

  const selected = rows.filter(
    (row) => isChecked(row) && !connectedKeys.has(rowKey(row)),
  );

  function toggle(row: Row) {
    setOverrides((current) => {
      const next = new Map(current);
      next.set(rowKey(row), !isChecked(row));
      return next;
    });
  }

  async function lookUp(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const wabaId = wabaDraft.trim();
    if (!relayUrl || lookupBusy) return;
    if (!/^\d+$/u.test(wabaId)) {
      setLookupError("Enter the WhatsApp account ID, numbers only.");
      return;
    }
    const accessToken = keyDraft.trim();
    setLookupBusy(true);
    setLookupError("");
    try {
      const found = await loadAvailableWhatsAppNumbers(relayUrl, {
        wabaId,
        accessToken: accessToken || undefined,
      });
      if (accessToken) accountKeys.current.set(wabaId, accessToken);
      setExtraAccounts((current) => [
        ...current.filter(
          (account) => !found.some((entry) => entry.wabaId === account.wabaId),
        ),
        ...found,
      ]);
      setWabaDraft("");
      setKeyDraft("");
      if (found.every((account) => account.numbers.length === 0)) {
        setLookupError("That account has no WhatsApp numbers yet.");
      }
    } catch (error) {
      if (isWhatsAppEndpointMissing(error)) {
        onEndpointMissing();
        return;
      }
      setLookupError(
        whatsappAccountLookupMessage(
          relayErrorDetails(error).code,
          error instanceof Error ? error.message : "Could not look that up.",
        ),
      );
    } finally {
      setLookupBusy(false);
    }
  }

  async function connect() {
    if (!relayUrl || connecting || selected.length === 0) return;
    setConnecting(true);
    setFormError("");
    const nextErrors = new Map<string, string>();
    const nextConnected = new Set(connectedKeys);
    let connectedCount = 0;
    try {
      const byAccount = new Map<string, Row[]>();
      for (const row of selected) {
        byAccount.set(row.wabaId, [...(byAccount.get(row.wabaId) ?? []), row]);
      }
      for (const [wabaId, accountRows] of byAccount) {
        try {
          const results = await addWhatsAppNumbers(relayUrl, {
            wabaId,
            phoneNumberIds: accountRows.map((row) => row.number.phoneNumberId),
            accessToken: accountKeys.current.get(wabaId),
          });
          for (const row of accountRows) {
            const result = results.find(
              (entry) => entry.phoneNumberId === row.number.phoneNumberId,
            );
            if (result?.ok) {
              nextConnected.add(rowKey(row));
              connectedCount += 1;
            } else {
              nextErrors.set(
                rowKey(row),
                result?.message ?? "Colony could not connect this number.",
              );
            }
          }
        } catch (error) {
          if (isWhatsAppEndpointMissing(error)) {
            onEndpointMissing();
            return;
          }
          const message =
            error instanceof Error
              ? error.message
              : "Colony could not connect these numbers.";
          for (const row of accountRows) nextErrors.set(rowKey(row), message);
        }
      }
    } finally {
      setConnecting(false);
    }
    setRowErrors(nextErrors);
    setConnectedKeys(nextConnected);
    if (connectedCount > 0) {
      await queryClient.invalidateQueries({
        queryKey: whatsappOutreachQueryKeys.all,
      });
    }
    if (nextErrors.size === 0) {
      onSuccess(
        connectedCount === 1
          ? "1 number connected."
          : `${connectedCount} numbers connected.`,
      );
      onClose();
    } else if (connectedCount > 0) {
      setFormError(
        `${connectedCount} connected. Fix the rest below, then connect again.`,
      );
    }
  }

  const loading = availableQuery.isPending && !availableQuery.isError;
  const listError =
    availableQuery.isError && !isWhatsAppEndpointMissing(availableQuery.error)
      ? whatsappAccountLookupMessage(
          relayErrorDetails(availableQuery.error).code,
          availableQuery.error instanceof Error
            ? availableQuery.error.message
            : "Could not read your numbers from Meta.",
        )
      : "";

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !connecting) onClose();
      }}
      open
    >
      <DialogContent
        className="max-w-[40rem]"
        data-testid="whatsapp-add-numbers-dialog"
      >
        <div className="c3wa-root c3wa-add-numbers">
          <DialogTitle className="c3wa-add-title">Add numbers</DialogTitle>
          <DialogDescription className="c3wa-sr-only">
            Choose the WhatsApp numbers from Meta that Colony should send from.
          </DialogDescription>
          {loading ? (
            <p aria-busy="true" className="c3wa-add-status" role="status">
              Looking in your Meta account…
            </p>
          ) : null}
          {listError ? (
            <p className="c3wa-add-error" role="alert">
              {listError}
            </p>
          ) : null}
          {accounts.map((account, index) => (
            <section
              aria-label={
                index === 0
                  ? "In your Meta account"
                  : `WhatsApp account ${account.wabaId}`
              }
              className="c3wa-add-group"
              key={account.wabaId}
            >
              <h3 className="c3wa-eyebrow">
                {index === 0
                  ? "In your Meta account"
                  : `Account ${account.wabaId}`}
              </h3>
              <ul className="c3wa-add-list">
                {byPickOrder(account.numbers).map((number) => {
                  const row = { wabaId: account.wabaId, number };
                  return (
                    <NumberChoice
                      checked={isChecked(row)}
                      connected={connectedKeys.has(rowKey(row))}
                      error={rowErrors.get(rowKey(row))}
                      key={rowKey(row)}
                      onToggle={() => toggle(row)}
                      row={row}
                    />
                  );
                })}
                {account.numbers.length === 0 ? (
                  <li className="c3wa-add-empty">
                    No numbers in this account yet.
                  </li>
                ) : null}
              </ul>
            </section>
          ))}
          {!loading && !listError && accounts.length === 0 ? (
            <p className="c3wa-add-status">
              Meta shows no WhatsApp numbers for this business yet.
            </p>
          ) : null}
          {showOther ? (
            <form
              className="c3wa-add-other"
              data-testid="whatsapp-add-other-form"
              onSubmit={(event) => void lookUp(event)}
            >
              <div className="cs-field">
                <label className="cs-label" htmlFor="wa-add-waba">
                  WhatsApp account ID
                </label>
                <input
                  autoComplete="off"
                  className="cs-input"
                  data-testid="wa-add-waba"
                  id="wa-add-waba"
                  inputMode="numeric"
                  onChange={(event) => setWabaDraft(event.currentTarget.value)}
                  placeholder="Numbers only"
                  value={wabaDraft}
                />
              </div>
              <div className="cs-field">
                <label className="cs-label" htmlFor="wa-add-key">
                  Access key (optional)
                </label>
                <input
                  autoComplete="off"
                  className="cs-input"
                  data-testid="wa-add-key"
                  id="wa-add-key"
                  onChange={(event) => setKeyDraft(event.currentTarget.value)}
                  placeholder="Only if Colony's key cannot see it"
                  type="password"
                  value={keyDraft}
                />
              </div>
              <Button
                disabled={lookupBusy || !wabaDraft.trim()}
                size="sm"
                type="submit"
                variant="outline"
              >
                {lookupBusy ? "Looking…" : "Look up"}
              </Button>
              {lookupError ? (
                <p
                  className="c3wa-add-error"
                  data-testid="whatsapp-add-lookup-error"
                  role="alert"
                >
                  {lookupError}
                </p>
              ) : null}
            </form>
          ) : null}
          {formError ? (
            <p className="c3wa-add-error" role="alert">
              {formError}
            </p>
          ) : null}
          <div className="c3wa-add-footer">
            <Button
              aria-expanded={showOther}
              className="c3wa-add-other-toggle"
              onClick={() => setShowOther((open) => !open)}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Link2 aria-hidden="true" size={14} />
              Another Meta account
            </Button>
            <span className="c3wa-composer-spacer" />
            <Button
              disabled={connecting}
              onClick={onClose}
              type="button"
              variant="outline"
            >
              Cancel
            </Button>
            <Button
              data-testid="whatsapp-add-connect"
              disabled={connecting || selected.length === 0}
              onClick={() => void connect()}
              type="button"
            >
              {connecting ? "Connecting…" : connectLabel(selected.length)}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
