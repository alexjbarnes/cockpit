// The sessions nobody opened by hand: each one a scheduled job's run or a
// workflow's. A run spawns an ordinary session whose transcript looks like any
// other, so the run's own record of its session is the only reliable way to
// tell. A session stops being one of these when its run's record goes, by
// retention or with its job or issue.

import { getJobSessionIds } from "./job-storage";
import { getWorkflowSessionIds } from "./workflow-storage";

export function getRunSessionIds(): Set<string> {
  return new Set([...getJobSessionIds(), ...getWorkflowSessionIds()]);
}
