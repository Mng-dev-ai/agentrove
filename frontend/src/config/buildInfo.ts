export function formatBuildStamp(commit: string, dirty: boolean, date: string): string {
  const dirtyMark = dirty && commit !== 'unknown' ? '-dirty' : '';
  return `Build ${commit}${dirtyMark} · ${date}`;
}

export const BUILD_STAMP = formatBuildStamp(__BUILD_COMMIT__, __BUILD_DIRTY__, __BUILD_DATE__);
