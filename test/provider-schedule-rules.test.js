import assert from "node:assert/strict";
import { test } from "node:test";
import { scheduleAllows, slotClock, storedIntervalFits } from "../booking-calendar.js";
import { approvedBlocks, validScheduleHours } from "../provider-schedule-rules.js";

test("provider schedules preserve half-open boundaries and inherit only when unset", () => {
  const date = "2027-01-04";
  const hours = { mon: [["09:00", "12:00"], ["13:00", "17:00"]] };
  assert.ok(validScheduleHours(hours));
  assert.equal(validScheduleHours({ mon: [["09:00", "bad"]] }), false);
  assert.equal(validScheduleHours({ monday: [] }), false);
  const blocks = approvedBlocks({ blocks: [
    { start: date + "T10:00", end: date + "T11:00", status: "approved" },
    { start: date + "T14:00", end: date + "T15:00", status: "pending" },
  ] });
  assert.equal(scheduleAllows(hours, blocks, date, 9 * 60, 60), true);
  assert.equal(scheduleAllows(hours, blocks, date, 10 * 60, 15), false);
  assert.equal(scheduleAllows(hours, blocks, date, 11 * 60, 60), true);
  assert.equal(scheduleAllows(hours, blocks, date, 11 * 60 + 45, 30), false);
  assert.equal(scheduleAllows(hours, blocks, date, 14 * 60, 60), true);
  assert.equal(scheduleAllows({}, [], date, 9 * 60, 60), false);
  assert.equal(scheduleAllows(null, [], date, 9 * 60, 60), true);
});

test("stored conflicts account for next-day boundaries and repeated local hours", () => {
  const midnight = Date.parse("2027-01-04T00:00Z");
  const fullDay = { status: "approved", start: "2027-01-04T00:00", end: "2027-01-05T00:00" };
  assert.equal(storedIntervalFits({ hours: null, blocks: [fullDay] }, midnight - 1800000, midnight, "Europe/London"), true);
  assert.equal(storedIntervalFits({ hours: null, blocks: [fullDay] }, midnight - 1800000, midnight + 60000, "Europe/London"), false);
  assert.equal(slotClock("2027-10-31", "Europe/London")("01:30"), null);
  const block = { status: "approved", start: "2027-10-31T01:30", end: "2027-10-31T01:45" };
  assert.equal(storedIntervalFits({ hours: null, blocks: [block] }, Date.parse("2027-10-31T00:25Z"),
    Date.parse("2027-10-31T01:50Z"), "Europe/London"), false);
});
