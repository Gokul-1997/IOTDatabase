# Machine-reported components

Send the current controller setup in the normal telemetry message. Strings
preserve leading zeros in part and operation numbers. The field can be sent
when the component changes or repeated with each reading.

```json
{
  "component": {
    "part_name": "Valve body",
    "part_number": "00452-A",
    "operation_number": "OP20",
    "cycle_time_seconds": 45,
    "target": 160,
    "multiplication_factor": 2
  }
}
```

The part name and actual part number are required to create a record in
Component Master. Operation is optional. Cycle time, target and multiplier
are optional positive integers. Text fields accept up to 100 characters,
subject to the Component Master column limits. The same flat keys are
accepted. Live uses the active job or the explicit component identity.
`job_name` and the CNC program number remain program identifiers.

Omitting the field keeps the last reported component. Send `"component": null`
to clear it from Live when the machine unloads the part. This keeps the
Component Master record. A repeated reading does not add a row. Existing
software-managed jobs and historical production keep their accounting.

When the first part completes after a machine-reported Setting stop, the
collector can record the elapsed running cycle from consecutive readings
within the same shift and component. The API checks the recorded downtime
event before using it to estimate a missing Live target. A saved target or
configured cycle takes priority. The estimate uses the full shift minus its
configured break minutes and stays in the units of the machine part counter.

Use the authenticated machine telemetry topic and include the ordinary CNC
fields and timestamp with the component object. The token and machine
placement determine which company and machine receive the record.

## Rollout

Apply Backend migration `075_machine_component_observations.sql` before
starting the updated collector or deploying the updated API. The migration
grants the standard `machine_api_user` role execution of the recording
function. Installations using another collector role must grant it execution
of that function. Existing firmware can continue sending ordinary telemetry.

On staging, publish a full component on a test machine. Open Live Dashboard
and the machine page, wait for the dashboard refresh, then find the same
part number under Master → Component Entry. Repeat the reading and confirm
there is one entry. Change the part and confirm that Live updates and the
previous entry stays in Master.
