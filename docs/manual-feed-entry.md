# Manual and hand-fed entry

The History page now has a **Log Feed** button. It records feed that the device
did not report, without sending anything to the feeder.

## Sources

| Choice | Stored `source` | Meaning |
| --- | --- | --- |
| Hand-fed (whole day) | `hand_fed` | One daily total entered from a data sheet or a day the crew fed by hand |
| Manual dispense (dashboard) | `dashboard` | A one-off dispense the operator forgot to trigger in the app |
| Manual dispense (physical button) | `button` | A one-off dispense from the unit's physical button that was not recorded |

The amount is validated against the same 1–5,000 g bound as a normal feed and
the time cannot be in the future (5-minute clock tolerance). The row is written
with `dataSource = "manual"` and an audit event
(`metadata.kind = "manual_feed_entry"`).

## Hand-fed is one row per day

A hand-fed row is a **daily total**, not a meal. Logging the same local
(Asia/Manila) day again updates the existing row instead of adding a second one,
so the chart cannot double-count the day. Any duplicate hand-fed rows already
present are zeroed (not deleted) and the first is updated.

## What appears where

- Feed-per-day chart: a separate **Precision feeding (hand-fed, daily total)**
  colour, or the dashboard/button colour for a manual dispense.
- Event log: the source label and the grams; zero-gram correction rows stay
  hidden.
- History summary ("last feed", today, last 7 days): counted, because the pond
  received the feed. The "last machine feed" figure still ignores `hand_fed`.

## Adding it from the UI

1. Open **History**.
2. Click **Log Feed**.
3. Pick the source, enter the grams, adjust the local date/time, optionally add
   a note.
4. **Save feed**.

The page refreshes and the new row appears in the chart and event log.

## Code

- Server action: `apps/web/lib/actions/feed-log.ts`
- Dialog: `apps/web/components/LogFeedDialog.tsx`
- Allowed source list: `apps/web/lib/feed-sources.ts`

There is no `--restore` for a single manual entry; correct it by logging the
same day again (hand-fed) or zeroing the row through the audit/correction
workflow. The audit event preserves what was entered.
