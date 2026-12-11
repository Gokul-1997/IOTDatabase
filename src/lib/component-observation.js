function label(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || [...text].length > 100 || /[\u0000-\u001f\u007f]/.test(text) || /^(-+|n\/a|unknown)$/i.test(text)) return null;
  return text;
}

function positiveInteger(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value.trim()))) return null;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 2147483647 ? number : null;
}

/** An absent or invalid field never stands for a zero or clears a part. */
export function componentObservation(payload, previous) {
  if (payload.component === null) return null;
  const values = payload.component === undefined ? payload : payload.component;
  if (!values || typeof values !== 'object' || Array.isArray(values)) return previous;
  const partName = label(values.part_name);
  const partNumber = label(values.part_number);
  if (!partName && !partNumber) return previous;
  // Older controllers often repeat only the name. Keep the known number
  // while that same name is reported. A different name starts a new snapshot.
  if (!partNumber && partName === previous?.part_name) return previous;
  const operation = label(values.operation_number);
  const samePart = partNumber != null && partNumber === previous?.part_number &&
    (operation === null || operation === previous.operation_number);
  return {
    part_name: partName ?? (samePart ? previous.part_name : null),
    part_number: partNumber,
    operation_number: operation ?? (samePart ? previous.operation_number : null),
    cycle_time_seconds: positiveInteger(values.cycle_time_seconds) ?? (samePart ? previous.cycle_time_seconds : null),
    target: positiveInteger(values.target) ?? (samePart ? previous.target : null),
    multiplication_factor: positiveInteger(values.multiplication_factor) ?? (samePart ? previous.multiplication_factor : null),
    ...(samePart && previous.identity_observed_at ? { identity_observed_at: previous.identity_observed_at } : {})
  };
}
