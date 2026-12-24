import { execFileSync } from "node:child_process";

/** The command lines of the CLIs running for a session. There should only ever
 *  be one: any other is one Cockpit has lost track of and will never stop. */
export function sessionClis(sessionId: string): string[] {
  // -ww, or a ps that is not writing to a terminal may cut the lines short.
  const args = execFileSync("ps", ["-eww", "-o", "args"], { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
  return args.split("\n").filter((line) => line.includes(`--session-id ${sessionId}`) || line.includes(`--resume ${sessionId}`));
}
