// Loaded by DevEco, not the runner. Keep this module dependency-free apart
// from builtins. Never print model content, raw identifiers or tool arguments.
import { createHash } from "node:crypto";

interface Delta {
  type: string;
  properties?: { sessionID?: string; messageID?: string; field?: string; delta?: string };
}

export async function ArktsStreamProgress() {
  // Bound the state even for a long-lived plugin host. Separate child sessions
  // must not suppress the primary session's progress reports.
  const last = new Map<string, number>();
  let seq = 0;
  return {
    event: async ({ event }: { event: Delta }) => {
      if (event.type !== "message.part.delta") return;
      const p = event.properties;
      if (p?.field !== "text" || typeof p.delta !== "string" || !p.delta.trim() ||
          typeof p.sessionID !== "string" || !p.sessionID ||
          typeof p.messageID !== "string" || !p.messageID) return;
      const time = performance.now();
      if (time - (last.get(p.sessionID) ?? -Infinity) < 2000) return;
      if (last.size >= 64) last.delete(last.keys().next().value!);
      last.set(p.sessionID, time);
      const key = createHash("sha256").update(JSON.stringify([p.sessionID, p.messageID])).digest("hex");
      process.stderr.write(`ARKTS_STREAM_V1 ${key} ${++seq}\n`);
    },
  };
}
