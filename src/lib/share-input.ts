// Only extract the fragment. A pasted URL is never opened or fetched.
export function readShareInput(input: string) {
  const raw = input.slice(0, 2048).split('#').pop() ?? '';
  try {
    return decodeURIComponent(raw).trim().toUpperCase();
  } catch {
    return '';
  }
}
