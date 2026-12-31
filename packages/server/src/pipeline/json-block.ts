// The last fenced json block that is closed. A text inside the JSON can quote a code block, so the block ends at the
// first fence that leaves valid JSON; when none does, at the first fence.
export function lastJsonBlock(text: string): string | undefined {
  const at = lastJsonBlockAt(text);
  return at === undefined ? undefined : text.slice(...at.json);
}

export function lastJsonBlockAt(text: string): Record<"open" | "json" | "close", [number, number]> | undefined {
  for (const open of [...text.matchAll(/```json[^\S\r\n]*\r?\n/g)].reverse()) {
    const start = open.index + open[0].length;
    const rest = text.slice(start);
    const ends = [...rest.matchAll(/```/g)].map((fence) => rest.slice(0, fence.index));
    const block = ends.find((one) => /[}\]]\s*$/.test(one) && isJson(one)) ?? ends[0];
    if (block === undefined) continue;
    const end = start + block.length;
    return { open: [open.index, start], json: [start, end], close: [end, end + 3] };
  }
  return undefined;
}

export const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};
