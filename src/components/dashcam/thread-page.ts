/** 线程分页的纯逻辑：按 date:traceId 去重，保持全局序号顺序。 */
import type { DashcamThreadTurn } from "@/server/dashcam/types";

export const threadTurnKey = (turn: DashcamThreadTurn): string => `${turn.date}:${turn.traceId}`;

export function mergeThreadPages(
  loaded: readonly DashcamThreadTurn[],
  incoming: readonly DashcamThreadTurn[],
): DashcamThreadTurn[] {
  const merged = new Map(loaded.map((turn) => [threadTurnKey(turn), turn]));
  for (const turn of incoming) merged.set(threadTurnKey(turn), turn);
  return [...merged.values()].sort((a, b) => a.index - b.index);
}

export function sortTurnsDescending(turns: readonly DashcamThreadTurn[]): DashcamThreadTurn[] {
  return [...turns].sort((a, b) => b.index - a.index);
}
