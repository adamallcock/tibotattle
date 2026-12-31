function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (!value || typeof value !== "object") return value;
  // Materialize the sorted fields directly, without a temporary pair per
  // key. A null prototype treats "__proto__" like every other JSON name.
  const sorted = Object.create(null);
  for (const key of Object.keys(value).sort()) sorted[key] = sortJsonValue(value[key]);
  return sorted;
}

export function stableJson(value) {
  return `${JSON.stringify(sortJsonValue(value), null, 2)}\n`;
}
