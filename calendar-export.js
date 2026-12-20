const columns = [
  ["Service", "service"], ["Provider", "provider"], ["Status", "status"],
  ["Recorded local date", "local_date"], ["Recorded local time", "local_time"],
  ["Original time zone", "original_timezone"], ["Starts at UTC", "starts_at"],
  ["Ends at UTC", "ends_at"], ["Duration minutes", "duration_minutes"],
  ["Price minor units", "price_cents"], ["Currency", "currency"],
];

function csvCell(value) {
  let text = String(value ?? "");
  // Spreadsheet programs can treat a quoted cell as a formula after trimming or normalizing it.
  if (/^[=+@-]/u.test(text.normalize("NFKC").replace(/^[\s\p{Cc}\p{Cf}]+/u, "")) ||
      /^[\t\r\n]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function exportCalendarCsv({ bookings }) {
  const row = (values) => values.map(csvCell).join(",");
  const utc = (instant) => instant ? new Date(instant).toISOString() : "";
  return [
    row(columns.map(([heading]) => heading)),
    ...bookings.map((booking) => row(columns.map(([, key]) =>
      key === "starts_at" || key === "ends_at" ? utc(booking[key]) : key === "status" ? booking.attendance_state ?? booking.status : booking[key]))),
  ].join("\r\n") + "\r\n";
}
