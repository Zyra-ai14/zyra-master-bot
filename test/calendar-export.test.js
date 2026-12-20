import assert from "node:assert/strict";
import { test } from "node:test";
import { exportCalendarCsv } from "../calendar-export.js";

test("calendar CSV quotes fields, neutralizes formulas and leaves missing intervals blank", () => {
  const csv = exportCalendarCsv({ bookings: [{
    service: " ＝2+2", provider: 'Alex, "Fixture"', status: "booked",
    local_date: "2027-01-04", local_time: "10:30",
    name: "Private customer", phone: "07700900123", zyra_reference: "secret-reference",
  }] });
  assert.equal(csv.split("\r\n")[1],
    `"' ＝2+2","Alex, ""Fixture""","booked","2027-01-04","10:30","","","","","",""`);
  assert.doesNotMatch(csv, /Private customer|07700900123|secret-reference/);
});
