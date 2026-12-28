"use client";

import { Plus } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/**
 * The heading over a workflow's statuses, with a way to bring in one the board
 * does not have: a different kind of work usually starts at a status of its
 * own. Naming one opens it, and it is added to the board only if something is
 * said to happen there and the workflow is saved.
 */
export function PathHeading({ statuses, onOpen }: { statuses: readonly string[]; onOpen: (status: string) => void }) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const wanted = name.trim();

  function close() {
    setNaming(false);
    setName("");
  }

  return (
    <div className="space-y-2">
      <div className="flex min-h-9 items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">What happens at each status</h2>
        {!naming && (
          <Button size="sm" variant="ghost" onClick={() => setNaming(true)} data-testid="status-add">
            <Plus className="mr-1 h-3.5 w-3.5" />
            Add a status
          </Button>
        )}
      </div>
      {naming && (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!wanted) return;
            onOpen(statuses.find((status) => status.toLowerCase() === wanted.toLowerCase()) ?? wanted);
            close();
          }}
        >
          <Input
            autoFocus
            aria-label="Name of the new status"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && close()}
            placeholder="Name, e.g. Investigating"
            data-testid="status-add-name"
          />
          <Button type="submit" disabled={!wanted} data-testid="status-add-open">
            Add
          </Button>
          <Button type="button" variant="outline" onClick={close}>
            Cancel
          </Button>
        </form>
      )}
    </div>
  );
}
