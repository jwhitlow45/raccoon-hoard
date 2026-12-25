let made: string | null = null;

/** New page made this page, whose screen opens next. */
export function pageMade(pageId: string): void {
  made = pageId;
}

/** Whether `pageId` is the page just made, once: any page that opens forgets it. */
export function takePageMade(pageId: string): boolean {
  const itself = made === pageId;
  made = null;
  return itself;
}
