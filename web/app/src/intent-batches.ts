// Both batch operations accept at most 500 intent IDs per request.
export function* intentBatches(ids: string[]) {
  const limit = 500;
  for (let start = 0; start < ids.length; start += limit) {
    yield ids.slice(start, start + limit);
  }
}
