import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dueStatus } from "../src/lib/dueDate";
import { isDue } from "../src/lib/srs";
import type { Card } from "../src/types";

const originalTz = process.env.TZ;
const setTz = (tz: string | undefined) => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
};
afterEach(() => setTz(originalTz));

const ready = { kind: "ready" };
const today = { kind: "today" };
const future = (days: number) => ({ kind: "future", days });

describe("Asia/Tokyo", () => {
  beforeEach(() => setTz("Asia/Tokyo"));

  it.each([
    ["2026-12-26T09:00", "2026-12-26T08:59", ready],
    ["2026-12-26T09:00", "2026-12-26T09:00", ready],
    ["2026-12-26T09:00", "2026-12-26T15:00", today],
    ["2026-12-26T09:00", "2026-12-26T23:59:59.999", today],
    ["2026-12-26T09:00", "2026-12-27T00:00", future(1)],
    ["2026-12-26T09:00", "2026-12-27T15:00", future(1)],
    ["2026-12-26T09:00", "2026-12-27T23:59:59.999", future(1)],
    ["2026-12-26T09:00", "2026-12-28T00:00", future(2)],
    ["2026-12-26T09:00", "2026-12-28T15:00", future(2)],
    ["2026-12-26T23:59:59", "2026-12-27T00:00", future(1)],
    ["2026-12-27T00:00", "2026-12-27T15:00", today],
    ["2026-12-31T18:00", "2027-01-01T18:00", future(1)],
  ])("now %s, due %s", (now, due, expected) => {
    expect(dueStatus(new Date(due).toISOString(), new Date(now))).toEqual(expected);
  });
});

it("uses the learner's local date rather than the UTC date", () => {
  const now = new Date("2026-12-26T14:00:00Z");
  const due = "2026-12-26T16:00:00.000Z";
  setTz("Asia/Tokyo"); // 23:00 -> 01:00 the next day
  expect(dueStatus(due, now)).toEqual(future(1));
  setTz("America/New_York"); // 09:00 -> 11:00 the same day
  expect(dueStatus(due, now)).toEqual(today);
});

describe("America/New_York around DST changes", () => {
  beforeEach(() => setTz("America/New_York"));

  it.each([
    // 2026-03-08 has 23 hours.
    ["2026-03-07T12:00", "2026-03-08T23:59", future(1)],
    ["2026-03-08T00:00", "2026-03-08T23:59", today],
    ["2026-03-08T00:00", "2026-03-09T00:00", future(1)],
    ["2026-03-07T12:00", "2026-03-10T00:00", future(3)],
    // 2026-11-01 has 25 hours.
    ["2026-11-01T00:00", "2026-11-01T23:59", today],
    ["2026-11-01T00:00", "2026-11-02T00:00", future(1)],
    ["2026-10-31T12:00", "2026-11-02T23:59", future(2)],
  ])("now %s, due %s", (now, due, expected) => {
    expect(dueStatus(new Date(due).toISOString(), new Date(now))).toEqual(expected);
  });

  it("runs on a runtime that applies DST", () => {
    const hours = (a: string, b: string) => (new Date(b).getTime() - new Date(a).getTime()) / 3_600_000;
    expect(hours("2026-03-08T00:00", "2026-03-09T00:00")).toBe(23);
    expect(hours("2026-11-01T00:00", "2026-11-02T00:00")).toBe(25);
  });
});

it.each(["", "not-a-date", "2026-13-40T00:00:00Z"])("returns null for the invalid date %j", (dueAt) => {
  expect(dueStatus(dueAt, new Date("2026-12-26T00:00:00Z"))).toBeNull();
});

it("is ready exactly when the review queue treats the card as due", () => {
  const now = new Date("2026-12-26T00:00:00Z");
  for (const offset of [-86_400_000, -1, 0, 1, 86_400_000]) {
    const dueAt = new Date(now.getTime() + offset).toISOString();
    expect(dueStatus(dueAt, now)?.kind === "ready").toBe(isDue({ dueAt } as Card, now));
  }
});
