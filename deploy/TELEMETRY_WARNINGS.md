# Reading the collector warnings

PM2 resets its restart delay after a stable run. To investigate a restart, check the preceding shutdown signal, exit code, pending journal count and the next MQTT connection. An intentional Redis quit during shutdown logs at info level. An unexpected close still warns. Check Redis readiness and live delivery counters after reconnect.

## Readings arriving late

Lag is collector receipt time minus the observation time. CNC uses epoch seconds in `time`. A standalone energy packet can use a timezone-qualified `timestamp`. The PM2 timestamp is IST and JSON `t` is UTC. Their 5h30m difference is normal.

Read the summary for each source independently. The collector logs a reminder every 15 minutes during persistent lag. Counts cover the indicated window only.

- `late_readings` counts observations over 10 seconds old, including stale readings. This count alone cannot establish data loss.
- `stale_readings` counts the subset over 300 seconds old. Exactly 300 seconds stays within the age limit. A younger out-of-order packet can still be set aside.
- `stale_by_machine` gives the stale count for each affected machine and the subset marked retained by the broker. A publisher can replay old samples without the RETAIN flag.
- Compare these observations with committed rows in `telemetry_late` and the writer counters. An alert can precede a database commit.
- If `outcomes.invalid_empty_machine_key` increases, check publisher configuration for `machines//telemetry`. Configure the assigned machine key securely. This counter is a subset of `invalid`. Never assign a missing key by guessing from an IP address.

- Machine 23: 61,762,437ms is about 17h 9m 22s old.
- Other listed machines: roughly 10–24s, above the 10s warning threshold.
- Readings older than 5 minutes are journaled for `telemetry_late`; they are not advertised as current telemetry or blindly credited to current production.
- Delay can come from broker/gateway replay, polling/buffering, network delay or an incorrect sender clock. These log lines alone do not identify which one.

Check the Ubuntu and gateway clocks/time synchronization, and whether the gateway republishes old samples after disconnection. Keep sample timestamps as the original observation time; do not rewrite old timestamps to make delayed data appear current. Inspect `/health` and `/metrics`, including writer state, pending journal, last MQTT message and per-machine ingress lag. Check an actual fresh sample for each affected machine.

The previous logger could announce “readings on time again” when no late readings appeared in a window, even if the affected machine had gone silent. The correction requires an actual subsequent on-time reading for each recovered machine. Silent machines expire from the lag view without being labelled recovered. Default offline/freshness handling remains separate.

## run_time outside the accepted integer range

All three CNC durations must be nonnegative. The database writer accepts `run_time` through 2,147,483,647 and preserves the wider safe integer range of `total_run_time` and `total_cutting_time`. An invalid field becomes NULL. Other fields, including valid zero durations, remain available. A positive value within the storage range can still be incorrect at the publisher.

Verify the controller/device field and unit before choosing a correction. A milliseconds counter needs explicit, documented conversion if the API contract is seconds; a legitimate large integer counter may need a matching schema and collector change. Do not guess the unit, clamp the counter, divide every device's value by 1000, or widen a compressed Timescale column without version/restore review. Existing warning suppression is once per machine/column per 10 minutes.

Review the database types with a read-only query:

```sql
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'telemetry_raw'
  AND column_name IN ('run_time', 'total_run_time', 'total_cutting_time');
```

Compare consecutive samples containing only `time`, `run_time`, `total_run_time` and `total_cutting_time` against controller readings. Check return codes, field mapping, signedness and units. The dashboard calculates production runtime from state observations and `production_hourly.run_seconds` independently of these three counters.
