import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";

/**
 * Live browser check for the published public site.
 *
 * Runs against the deployed site (not a local build) on a schedule, so a
 * regression in the layout, colour switch, phone menu, contact button, CSP
 * header or console output is caught without a manual look. Override the target
 * with PUBLIC_SITE_CHECK_URL; set PLAYWRIGHT_CHROMIUM_EXECUTABLE to use an
 * already installed Chromium or Edge locally.
 */
const BASE_URL = (
  process.env.PUBLIC_SITE_CHECK_URL?.trim() || "https://opencompany.innotel.site/site"
).replace(/\/+$/, "");
const CONTACT_EMAIL = "hello@innotel.us";
const NAV_TIMEOUT = 45_000;

let browser: Browser | null = null;
let unavailable: string | null = null;

before(async () => {
  try {
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  } catch (error) {
    if (process.env.CI) throw error;
    unavailable = `Chromium is unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
});

after(async () => {
  await browser?.close().catch(() => undefined);
});

function requireBrowser(): Browser {
  if (unavailable) throw new Error(unavailable);
  if (!browser) throw new Error("Browser is not ready");
  return browser;
}

function watchErrors(page: Page, label: string): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`${label} page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`${label} console error: ${message.text()}`);
  });
  return errors;
}

function cspDirectives(csp: string): Map<string, string> {
  const directives = new Map<string, string>();
  for (const part of csp.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    directives.set(name.toLowerCase(), values.join(" "));
  }
  return directives;
}

interface HttpResult {
  status(): number;
  headers(): Record<string, string>;
}

async function assertCsp(response: HttpResult | null, label: string): Promise<Map<string, string>> {
  assert.ok(response, `${label}: got a response`);
  assert.equal(response.status(), 200, `${label}: status is 200`);
  const csp = response.headers()["content-security-policy"] ?? "";
  assert.ok(csp.length > 0, `${label}: CSP header is present`);
  const directives = cspDirectives(csp);
  assert.equal(directives.get("default-src"), "'none'", `${label}: default-src is none`);
  assert.equal(directives.get("form-action"), "'none'", `${label}: form-action is none`);
  assert.equal(directives.get("base-uri"), "'none'", `${label}: base-uri is none`);
  assert.equal(directives.get("frame-ancestors"), "'none'", `${label}: frame-ancestors is none`);
  assert.match(directives.get("style-src") ?? "", /(^|\s)'self'(\s|$)/, `${label}: style-src allows the site stylesheet`);
  assert.doesNotMatch(csp, /'unsafe-inline'|'unsafe-eval'/, `${label}: CSP does not allow unsafe inline or eval`);
  return directives;
}

async function openPage(page: Page, path: string, label: string): Promise<Map<string, string>> {
  const url = path ? `${BASE_URL}/${path}` : BASE_URL;
  const response = await page.goto(url, { waitUntil: "networkidle", timeout: NAV_TIMEOUT });
  return assertCsp(response, label);
}

interface LayoutInfo {
  title: string;
  lang: string;
  clientWidth: number;
  scrollWidth: number;
  h1Count: number;
  h1: string;
  sections: string[];
  navLinks: string[];
  logo: { width: number; height: number } | null;
  background: string;
  brand: string;
  footerMailto: boolean;
}

async function assertLayout(page: Page, label: string, expectedSections: string[]): Promise<LayoutInfo> {
  const info = await page.evaluate(() => {
    const root = document.getElementById("top");
    const rootStyle = root ? getComputedStyle(root) : null;
    const logo = document.querySelector(".logo svg")?.getBoundingClientRect();
    return {
      title: document.title,
      lang: document.documentElement.lang,
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      h1Count: document.querySelectorAll("h1").length,
      h1: document.querySelector("h1")?.textContent?.trim() ?? "",
      sections: [...document.querySelectorAll("section[id]")].map((section) => section.id),
      navLinks: [...document.querySelectorAll("header nav a")].map((link) => link.getAttribute("href") ?? ""),
      logo: logo ? { width: logo.width, height: logo.height } : null,
      background: rootStyle?.backgroundColor ?? "",
      brand: rootStyle?.getPropertyValue("--brand").trim() ?? "",
      footerMailto: Boolean(document.querySelector('footer a[href^="mailto:"]')),
    };
  });
  assert.match(info.title, /Innotel Labs/, `${label}: title names Innotel Labs`);
  assert.equal(info.lang, "en", `${label}: page declares its language`);
  assert.equal(info.h1Count, 1, `${label}: page has exactly one h1`);
  assert.ok(info.h1.length > 0, `${label}: h1 has text`);
  assert.ok(info.logo && info.logo.width > 0 && info.logo.height > 0, `${label}: logo is visible`);
  assert.ok(
    info.scrollWidth <= info.clientWidth + 1,
    `${label}: no horizontal overflow (${info.scrollWidth} > ${info.clientWidth})`,
  );
  assert.ok(info.navLinks.length >= 5, `${label}: header navigation is present`);
  assert.ok(info.footerMailto, `${label}: footer keeps the contact mailto link`);
  for (const id of expectedSections) {
    assert.ok(info.sections.includes(id), `${label}: section #${id} is present`);
  }
  assert.notEqual(info.background, "", `${label}: page background is set`);
  assert.notEqual(info.brand, "", `${label}: brand colour is set`);
  return info;
}

async function readTheme(page: Page) {
  return page.evaluate(() => {
    const root = document.getElementById("top");
    const toggle = document.getElementById("theme-toggle") as HTMLInputElement | null;
    const style = root ? getComputedStyle(root) : null;
    return {
      checked: Boolean(toggle?.checked),
      background: style?.backgroundColor ?? "",
      brand: style?.getPropertyValue("--brand").trim() ?? "",
    };
  });
}

function brightness(rgb: string): number {
  const match = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) throw new Error(`Unrecognised colour: ${rgb}`);
  return Number(match[1]) + Number(match[2]) + Number(match[3]);
}

async function assertColourSwitch(page: Page, label: string): Promise<void> {
  const light = await readTheme(page);
  assert.equal(light.checked, false, `${label}: starts in light mode`);

  await page.locator("label.moon").click();
  const dark = await readTheme(page);
  assert.equal(dark.checked, true, `${label}: colour switch turns on`);
  assert.notEqual(dark.background, light.background, `${label}: dark mode changes the background`);
  assert.notEqual(dark.brand, light.brand, `${label}: dark mode changes the brand colour`);
  assert.ok(
    brightness(dark.background) < brightness(light.background),
    `${label}: dark mode is darker (${dark.background} vs ${light.background})`,
  );

  await page.locator("label.moon").click();
  const back = await readTheme(page);
  assert.equal(back.checked, false, `${label}: colour switch turns off`);
  assert.equal(back.background, light.background, `${label}: light background returns`);
  assert.equal(back.brand, light.brand, `${label}: light brand colour returns`);
}

async function readMenu(page: Page) {
  return page.evaluate(() => {
    const nav = document.querySelector("header nav");
    const menu = document.querySelector("label.menu");
    const toggle = document.getElementById("nav-toggle") as HTMLInputElement | null;
    const rect = nav?.getBoundingClientRect();
    return {
      checked: Boolean(toggle?.checked),
      navDisplay: nav ? getComputedStyle(nav).display : "missing",
      menuDisplay: menu ? getComputedStyle(menu).display : "missing",
      direction: nav ? getComputedStyle(nav).flexDirection : "",
      navHeight: rect?.height ?? 0,
      visibleLinks: [...document.querySelectorAll("header nav a")].filter(
        (link) => link.getBoundingClientRect().height > 0,
      ).length,
    };
  });
}

test("desktop layout, colour switch and every page work on the live site", async (t) => {
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const context = await requireBrowser().newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = watchErrors(page, "desktop");
  try {
    await openPage(page, "", "desktop home");
    await assertLayout(page, "desktop home", ["work", "products", "approach", "contact"]);
    assert.equal(await page.locator("header nav").isVisible(), true, "desktop header navigation is visible");
    await assertColourSwitch(page, "desktop");

    await openPage(page, "about.html", "desktop about");
    await assertLayout(page, "desktop about", ["services", "approach"]);

    await openPage(page, "contact.html", "desktop contact");
    await assertLayout(page, "desktop contact", ["contact", "contact-details"]);

    const stylesheet = await context.request.get(`${BASE_URL}/styles.css`);
    await assertCsp(stylesheet, "desktop stylesheet");
  } finally {
    await context.close();
  }
  assert.deepEqual(errors, [], "desktop pages logged no console errors");
});

test("phone layout, phone menu and colour switch work on the live site", async (t) => {
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const context = await requireBrowser().newContext({
    viewport: { width: 375, height: 812 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const errors = watchErrors(page, "phone");
  try {
    await openPage(page, "", "phone home");
    await assertLayout(page, "phone home", ["work", "products", "approach", "contact"]);

    const closed = await readMenu(page);
    assert.equal(closed.checked, false, "phone menu starts closed");
    assert.equal(closed.navDisplay, "none", "phone navigation is hidden when closed");
    assert.notEqual(closed.menuDisplay, "none", "phone menu button is visible");

    await page.locator("label.menu").click();
    const opened = await readMenu(page);
    assert.equal(opened.checked, true, "phone menu toggles on");
    assert.equal(opened.navDisplay, "flex", "phone navigation is shown when open");
    assert.equal(opened.direction, "column", "phone navigation stacks vertically");
    assert.ok(opened.navHeight >= 40, `phone menu has usable height (${opened.navHeight}px)`);
    assert.ok(opened.visibleLinks >= 5, `phone menu shows its links (${opened.visibleLinks})`);

    // The colour switch lives inside the opened phone menu.
    await assertColourSwitch(page, "phone");

    await page.locator("label.menu").click();
    const reclosed = await readMenu(page);
    assert.equal(reclosed.checked, false, "phone menu toggles off");
    assert.equal(reclosed.navDisplay, "none", "phone navigation hides again");

    await openPage(page, "about.html", "phone about");
    await assertLayout(page, "phone about", ["services", "approach"]);

    await openPage(page, "contact.html", "phone contact");
    await assertLayout(page, "phone contact", ["contact", "contact-details"]);
  } finally {
    await context.close();
  }
  assert.deepEqual(errors, [], "phone pages logged no console errors");
});

test("the contact mailto button hands off without a CSP error", async (t) => {
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const context = await requireBrowser().newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = watchErrors(page, "contact");
  const cdp = await context.newCDPSession(page);
  const navigations: string[] = [];
  await cdp.send("Page.enable");
  cdp.on("Page.frameRequestedNavigation", (event) => navigations.push(event.url));
  cdp.on("Page.frameScheduledNavigation", (event) => navigations.push(event.url));
  try {
    const directives = await openPage(page, "contact.html", "contact page");
    assert.equal(directives.get("form-action"), "'none'", "contact page keeps form-action none");

    const button = await page.evaluate(() => {
      const link = document.querySelector("a.contact-button");
      const rect = link?.getBoundingClientRect();
      return {
        forms: document.querySelectorAll("form").length,
        scripts: document.querySelectorAll("script").length,
        href: link?.getAttribute("href") ?? "",
        text: link?.textContent?.trim() ?? "",
        visible: Boolean(rect && rect.width > 0 && rect.height > 0),
      };
    });
    assert.equal(button.forms, 0, "contact page has no form");
    assert.equal(button.scripts, 0, "contact page has no script");
    assert.equal(button.visible, true, "contact button is visible");
    assert.ok(button.text.length > 0, "contact button has text");
    assert.ok(
      button.href.startsWith(`mailto:${CONTACT_EMAIL}?subject=`),
      `contact button opens a mailto link (got ${button.href})`,
    );
    const subject = new URL(button.href).searchParams.get("subject");
    assert.ok(subject && subject.length > 0, "contact mailto link carries a subject");

    await page.locator("a.contact-button").click();
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && !navigations.some((url) => /^mailto:/i.test(url))) {
      await page.waitForTimeout(100);
    }
    assert.ok(
      navigations.some((url) => /^mailto:/i.test(url)),
      `browser hands off to mailto (saw: ${navigations.join(", ") || "nothing"})`,
    );
    assert.equal(page.url(), `${BASE_URL}/contact.html`, "click leaves the contact page in place");
    assert.doesNotMatch(await page.title(), /not secure/i, "no mixed-content warning page is shown");
  } finally {
    await context.close();
  }
  const cspErrors = errors.filter((line) => /Content Security Policy|form-action|Refused to send form data/i.test(line));
  assert.deepEqual(cspErrors, [], "CSP does not block the contact button");
  assert.deepEqual(errors, [], "contact page logged no console errors");
});
