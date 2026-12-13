// Nothing is read or recorded until a page asks or Main explicitly submits.
import { parseResponsibilities, responsibilityScope, type ResponsibilitySnapshot } from "./responsibilities.ts";
import type { StoredMains } from "./main.ts";

export function createResponsibilities(readState: () => Promise<StoredMains>, now = Date.now) {
  const latest = new Map<string, ResponsibilitySnapshot>();
  let generation = 0;

  return {
    // A pending state read must not reintroduce a report after Main changed,
    // even if the person already chose the original Main again.
    changed(mains: StoredMains["mains"]) {
      generation++;
      for (const [project, report] of latest) {
        if (mains[project] !== report.mainId) latest.delete(project);
      }
    },
    async submit(raw: string, ctx: { projectId?: string; threadId?: string }) {
      const { projectId, threadId } = ctx;
      if (!projectId || !threadId || !responsibilityScope.safeParse({ projectId, mainId: threadId }).success) return false;
      const report = parseResponsibilities(raw, now());
      if (!report || report.mainId !== threadId) return false;
      const start = generation;
      const { mains } = await readState();
      if (start !== generation || mains[projectId] !== threadId) return false;
      const previous = latest.get(projectId);
      if (previous && previous.mainId === threadId && previous.generatedAt >= report.generatedAt) return false;
      latest.set(projectId, report);
      return true;
    },
    async read(input: unknown) {
      const scope = responsibilityScope.safeParse(input);
      if (!scope.success) return null;
      const { projectId, mainId } = scope.data;
      const start = generation;
      const { mains } = await readState();
      const report = latest.get(projectId);
      if (start !== generation || mains[projectId] !== mainId || report?.mainId !== mainId) return null;
      return report;
    },
  };
}
