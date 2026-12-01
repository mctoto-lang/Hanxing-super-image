export const SELECTION_COVER_PREFIX = "selection-covers/"

/** Used for display only. Scraped links are independently checked before any download. */
export function isSelectionCoverUrl(url: string | null): boolean {
  return !!url && URL.canParse(url) && new URL(url).pathname.startsWith("/" + SELECTION_COVER_PREFIX)
}
