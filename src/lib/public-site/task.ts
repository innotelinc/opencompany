/**
 * True when a task or routine title refers to the company's OWN public site
 * served at /site, rather than a customer deliverable. Work requests sometimes
 * say "company site" or "company website" instead of "public site".
 */
export function isPublicSiteTask(title: string): boolean {
  return /\b(?:public\s+site|company(?:'s)?\s+(?:public\s+)?(?:web\s*)?site)\b/i.test(title);
}
