// Exit when the stdio MCP client goes away.
//
// The server keeps several hourly timers and the governance HTTP listener, so once
// its client closed stdin the process lived on, kept :5681, and the next instance
// logged "port in use, skipping" while the orphan answered the bridge.
//
// Only a pipe or socket on stdin means "a client is attached". In the compose stack
// the server runs with stdin = /dev/null to serve the HTTP bridge alone; EOF there
// is immediate and must not stop it.

import { fstatSync } from "fs";

export function stdinIsClientPipe(fd = 0): boolean {
  try {
    const st = fstatSync(fd);
    return st.isFIFO() || st.isSocket();
  } catch {
    return false;
  }
}

export function exitWhenClientDisconnects(
  stdin: NodeJS.ReadableStream = process.stdin,
  exit: (code: number) => void = (code) => process.exit(code),
  isPipe: boolean = stdinIsClientPipe(),
): boolean {
  if (!isPipe) return false;
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    console.error("stdio client disconnected; exiting");
    exit(0);
  };
  stdin.once("end", stop);
  stdin.once("close", stop);
  return true;
}
