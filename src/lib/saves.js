// Saves still being written, so a reload (a new version) can wait for them.
const open = new Set();
export function trackSave(p) { open.add(p); p.finally(() => open.delete(p)); }
export async function savesDone() { while (open.size) await Promise.allSettled([...open]); }
