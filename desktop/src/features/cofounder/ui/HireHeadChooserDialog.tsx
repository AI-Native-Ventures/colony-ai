import { Button } from "@/shared/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui/dialog";

import type { FunctionId, FunctionSlotView } from "../cofounderRecords";
import { FUNCTION_DETAILS, FUNCTION_ORDER } from "../functions";

/** What a part of the company says about itself in the chooser. */
export function hireChoiceNote(slot: FunctionSlotView | undefined): string {
  if (slot?.state === "filled") return "Has a head";
  if (slot?.state === "covered_by_scout") return "Scout covers it for now";
  return "No head yet";
}

/**
 * "Hire an agent" from Team: pick the part of the company the new head will lead, then the
 * hire form for that part opens. A part that already has a head is shown but cannot be picked.
 * Only the owner hires; anyone else is told so in one line.
 */
export function HireHeadChooserDialog({
  canHire,
  onChoose,
  onOpenChange,
  open,
  slots,
}: {
  canHire: boolean;
  onChoose: (functionId: FunctionId) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  slots: readonly FunctionSlotView[];
}) {
  const slotFor = (functionId: FunctionId) =>
    slots.find((slot) => slot.functionId === functionId);
  const hirable = FUNCTION_ORDER.filter(
    (functionId) => slotFor(functionId)?.state !== "filled",
  );
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-w-md" data-testid="hire-chooser-dialog">
        <DialogHeader>
          <DialogTitle>Hire an agent</DialogTitle>
          <DialogDescription>
            {canHire
              ? "Pick the part of the company it will lead."
              : "Only the owner can hire an agent."}
          </DialogDescription>
        </DialogHeader>
        {canHire ? (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {FUNCTION_ORDER.map((functionId) => {
              const slot = slotFor(functionId);
              const taken = slot?.state === "filled";
              return (
                <li key={functionId}>
                  <Button
                    className="h-auto w-full justify-between py-3"
                    data-testid={`hire-chooser-${functionId}`}
                    disabled={taken}
                    onClick={() => onChoose(functionId)}
                    type="button"
                    variant="outline"
                  >
                    <span>{FUNCTION_DETAILS[functionId].name}</span>
                    <span className="text-xs font-normal text-muted-foreground">
                      {hireChoiceNote(slot)}
                    </span>
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : null}
        {canHire && hirable.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground" role="status">
            Every part of the company has a head.
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
