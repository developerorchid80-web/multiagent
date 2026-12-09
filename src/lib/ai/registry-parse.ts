/** Model ids from a provider's "list models" response (OpenAI-style `data[].id`, Google `models[].name`). Pure. */
export function modelIdsFrom(body: unknown): string[] {
  const b = body as { data?: { id?: unknown }[]; models?: { name?: unknown }[] } | null;
  const ids = [
    ...(Array.isArray(b?.data) ? b.data.map((m) => m?.id) : []),
    ...(Array.isArray(b?.models) ? b.models.map((m) => (typeof m?.name === "string" ? m.name.replace(/^models\//, "") : null)) : []),
  ];
  return ids.filter((x): x is string => typeof x === "string" && x.length > 0);
}
