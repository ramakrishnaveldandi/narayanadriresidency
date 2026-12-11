import { effect, resource, untracked } from '@angular/core';
import type { DataService } from '../core/data.service';
import type { MonthKey } from '../core/models';

/**
 * The selected month's record as a resource. It first shows the copy saved from the last
 * visit (instant), then swaps to the fresh copy as soon as the backend returns it.
 * Call from an injection context (a field initializer).
 */
export function liveMonthResource(data: DataService, selected: () => MonthKey | null) {
  const record = resource({
    params: () => selected() ?? undefined,
    loader: ({ params }) => data.getMonth(params),
  });
  effect(() => {
    const fresh = data.monthUpdated();
    if (fresh && fresh.bill.month === untracked(selected)) record.set(fresh);
  });
  return record;
}
