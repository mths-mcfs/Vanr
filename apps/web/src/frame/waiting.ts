// What waits on the person in the decision queue. An approval counts only for whoever may answer it, which
// the overview already says (`myApprovalQueue`); every other open item counts for whoever the server shows it
// to (its sector's members, the readers of its page or channel, the admins). The frame's badges and the home
// read the same page of the queue, so they never disagree.
import type { DecisionItem } from "@vanr/contract";

/** The first page of the open queue: past it, the count shows as "99+". */
export const OPEN_DECISIONS = { status: "open", limit: 100 } as const;

type Page = { readonly decisions: readonly DecisionItem[]; readonly nextCursor: string | null };

const others = (page: Page) => page.decisions.filter((item) => item.kind !== "action_approval");

/** How many decisions wait on the person. */
export function waitingDecisions(myApprovalQueue: number, page: Page): number {
  const count = myApprovalQueue + others(page).length;
  return page.nextCursor === null ? count : Math.max(count, OPEN_DECISIONS.limit);
}

/** How many of them are late or due within a day. */
export function urgentDecisions(page: Page, now: number): number {
  const soon = now + 24 * 60 * 60 * 1000;
  return others(page).filter((item) => item.dueAt !== null && Date.parse(item.dueAt) <= soon).length;
}
