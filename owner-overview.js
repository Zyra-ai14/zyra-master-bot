export function registerOwnerOverview(api, { pool, sessionDigest, clock, attendance }) {
  api.get("/businesses/:slug/overview", async (req, res, next) => {
    try {
      const { rows: [overview] } = await pool.query(
        `WITH tenant AS (
           SELECT b.id,b.name,coalesce(nullif(b.timezone,''),'UTC') AS timezone, b.locale
           FROM owner_sessions s JOIN owner_memberships m ON m.account_id=s.account_id AND m.role='owner'
           JOIN businesses b ON b.id=m.business_id
           WHERE s.token_digest=$1 AND s.expires_at > clock_timestamp() AND b.slug=$2
         ), local_day AS (
           SELECT t.*, ($3::timestamptz AT TIME ZONE t.timezone)::date AS today FROM tenant t
         ), bounds AS (
           SELECT t.*, t.today::timestamp AT TIME ZONE t.timezone AS day_start,
             (t.today+1)::timestamp AT TIME ZONE t.timezone AS day_end,
             (t.today-30)::timestamp AT TIME ZONE t.timezone AS activity_start,
             (t.today+7)::timestamp AT TIME ZONE t.timezone AS upcoming_end FROM local_day t
         )
         SELECT t.name,t.timezone,t.locale,to_char(t.today,'YYYY-MM-DD') AS today,
           (SELECT count(*)::int FROM bookings b WHERE b.business_id=t.id
             AND ((b.booking_starts_at >= t.day_start AND b.booking_starts_at < t.day_end)
               OR (b.booking_starts_at IS NULL AND b.date::text=to_char(t.today,'YYYY-MM-DD')))) AS today_total,
           (SELECT coalesce(jsonb_object_agg(state,total),'{}'::jsonb) FROM (
             SELECT CASE WHEN lower(trim(coalesce(b.status::text,'booked'))) IN ('cancelled','canceled')
                       THEN 'cancelled' ELSE coalesce(to_jsonb(b)->>'attendance_state','scheduled') END AS state,
                    count(*)::int AS total
             FROM bookings b WHERE b.business_id=t.id
               AND ((b.booking_starts_at >= t.day_start AND b.booking_starts_at < t.day_end)
                 OR (b.booking_starts_at IS NULL AND b.date::text=to_char(t.today,'YYYY-MM-DD')))
             GROUP BY 1
           ) a) AS attendance,
           (SELECT count(*)::int FROM (
             SELECT b.client_id FROM bookings b JOIN clients c ON c.id=b.client_id AND c.business_id=t.id
             WHERE b.business_id=t.id AND lower(trim(coalesce(b.status::text,'booked'))) NOT IN ('cancelled','canceled')
               AND ((b.booking_starts_at >= t.activity_start AND b.booking_starts_at < t.day_start)
                 OR (b.booking_starts_at IS NULL AND b.date::text >= to_char(t.today-30,'YYYY-MM-DD')
                   AND b.date::text < to_char(t.today,'YYYY-MM-DD') AND b.date::text ~ '^\\d{4}-\\d{2}-\\d{2}$'))
             GROUP BY b.client_id
           ) a) AS recent_customers,
           (SELECT coalesce(jsonb_agg((to_jsonb(a) - 'id') ORDER BY a.starts_at,a.id),'[]'::jsonb) FROM (
             SELECT b.id,b.service,b.booking_starts_at AS starts_at,p.name AS provider
             FROM bookings b LEFT JOIN providers p ON p.id=b.provider_id AND p.business_id=b.business_id
             WHERE b.business_id=t.id AND b.booking_starts_at >= $3 AND b.booking_starts_at < t.upcoming_end
               AND lower(trim(coalesce(b.status::text,'booked'))) NOT IN ('cancelled','canceled')
               AND coalesce(to_jsonb(b)->>'attendance_state','scheduled') NOT IN ('completed','no_show')
             ORDER BY b.booking_starts_at,b.id LIMIT 8
           ) a) AS upcoming
         FROM bounds t`, [sessionDigest(req), req.params.slug, new Date(clock())]
      );
      if (!overview) return res.sendStatus(404);
      res.json({ ...overview, attendance_enabled: attendance });
    } catch (error) { next(error); }
  });
}
