export function replaceColumn(values: readonly (string | null)[], find: string, replacement: string) {
  const changes = new Map<number, string>();
  if (!find || find === replacement) return { changes, matches: 0 };
  let matches = 0;
  // Both native edit previews require the complete value within 4096 Unicode scalars.
  // Check the resulting size before expanding repeated matches. Treat $&, $1, etc. literally.
  const delta = [...replacement].length - [...find].length;
  for (const [row, text] of values.entries()) {
    if (text === null) continue;
    let hits = 0;
    for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + find.length)) hits++;
    if (!hits) continue;
    if ([...text].length + hits * delta > 4096) {
      return { changes: new Map<number, string>(), matches: 0, error: "바꾼 값이 4,096자를 넘습니다. 바꿀 문자열을 줄이세요." };
    }
    changes.set(row, text.replaceAll(find, () => replacement));
    matches += hits;
  }
  return { changes, matches };
}
