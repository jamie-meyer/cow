// Nothing is read or recorded until a page asks or Main explicitly submits.
import { parseResponsibilities, responsibilityScope, type ResponsibilitySnapshot } from "./responsibilities.ts";
import type { StoredMains } from "./main.ts";

export function createResponsibilities(readState: () => Promise<StoredMains>, now = Date.now) {
  const latest = new Map<string, ResponsibilitySnapshot>();
  const pending = new Set<{ projectId: string; mainId: string }>();

  async function whileSelected<T>(projectId: string, mainId: string, fallback: T, finish: () => T): Promise<T> {
    const lookup = { projectId, mainId };
    pending.add(lookup);
    try {
      const { mains } = await readState();
      // Check and access the latest report in the same turn.
      return pending.has(lookup) && mains[projectId] === mainId ? finish() : fallback;
    } finally {
      pending.delete(lookup);
    }
  }

  return {
    // A pending state read must not reintroduce a report after Main changed,
    // even if the person already chose the original Main again.
    changed(mains: StoredMains["mains"]) {
      for (const lookup of pending) {
        if (mains[lookup.projectId] !== lookup.mainId) pending.delete(lookup);
      }
      for (const [project, report] of latest) {
        if (mains[project] !== report.mainId) latest.delete(project);
      }
    },
    async submit(raw: string, ctx: { projectId?: string; threadId?: string }) {
      const { projectId, threadId } = ctx;
      if (!projectId || !threadId || !responsibilityScope.safeParse({ projectId, mainId: threadId }).success) return false;
      const report = parseResponsibilities(raw, now());
      if (!report || report.mainId !== threadId) return false;
      return whileSelected(projectId, threadId, false, () => {
        const previous = latest.get(projectId);
        if (previous && previous.mainId === threadId && previous.generatedAt >= report.generatedAt) return false;
        latest.set(projectId, report);
        return true;
      });
    },
    async read(input: unknown) {
      const scope = responsibilityScope.safeParse(input);
      if (!scope.success) return null;
      const { projectId, mainId } = scope.data;
      return whileSelected(projectId, mainId, null, () => {
        const report = latest.get(projectId);
        return report?.mainId === mainId ? report : null;
      });
    },
  };
}
