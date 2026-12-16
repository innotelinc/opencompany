import "./helpers";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page, type ViewportSize } from "playwright";
import { createSession, SESSION_COOKIE } from "../src/lib/auth";
import { createCompanyEmployee } from "../src/lib/domain/commands";
import { clampSpendLimitCents } from "../src/lib/domain/limits";
import { PUBLIC_SITE_NAME } from "../src/lib/domain/public-site-version";
import {
  addDeliverableVersion,
  createDeliverable,
  getDeliverableByName,
  getEmployee,
  getOwner,
  listEmployees,
} from "../src/lib/domain/repo";
import { closeDb } from "../src/lib/db";
import { seedCompany } from "../scripts/seed";
import { cleanup, testDir } from "./helpers";

const SHARE_NAME = "Browser share deliverable";
const FAILED_NAME = "Browser failed deliverable";
const LIMIT_NAME = "Browser Limit Tester";

let companyId = "";
let limitEmployeeId = "";
let sessionToken = "";
let baseUrl = "";
let server: ChildProcess | null = null;
let serverLog = "";
let browser: Browser | null = null;
let unavailable: string | null = null;
let artifactCounter = 0;

function artifactDir(html: string): string {
  const dir = path.join(testDir, "artifacts", `browser-${++artifactCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), html);
  return dir;
}

function addVersion(deliverableId: string, marker: string, passed = true) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${marker}</title></head><body><h1>${marker}</h1></body></html>`;
  const artifactPath = artifactDir(html);
  return addDeliverableVersion({
    companyId,
    deliverableId,
    artifactPath,
    manifest: [{ path: "index.html", bytes: html.length, sha256: `browser-${artifactCounter}` }],
    entryFile: "index.html",
    notes: `${marker} notes`,
    checks: [
      {
        id: `chk_browser_${artifactCounter}`,
        name: "html_structure",
        passed,
        detail: passed ? "ok" : "missing link",
      },
    ],
    checksPassed: passed,
    createdByEmployeeId: listEmployees(companyId)[0]!.id,
    runId: `run_browser_${artifactCounter}`,
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function stopServer(): Promise<void> {
  const child = server;
  if (!child) return;
  server = null;
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish();
    }, 4_000);
    child.once("exit", finish);
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

before(async () => {
  process.env.OPENCOMPANY_DEPLOY_PROVIDER = "none";
  process.env.OPENCOMPANY_BROWSER_ENABLED = "0";
  companyId = seedCompany();
  const owner = getOwner(companyId);

  const shareDeliverable = createDeliverable({
    companyId,
    projectId: null,
    taskId: null,
    name: SHARE_NAME,
    kind: "report",
  });
  addVersion(shareDeliverable.id, "BROWSER-SHARE-MARKER", true);

  const failedDeliverable = createDeliverable({
    companyId,
    projectId: null,
    taskId: null,
    name: FAILED_NAME,
    kind: "report",
  });
  addVersion(failedDeliverable.id, "BROWSER-FAILED-MARKER", false);

  const site =
    getDeliverableByName(companyId, PUBLIC_SITE_NAME) ??
    createDeliverable({
      companyId,
      projectId: null,
      taskId: null,
      name: PUBLIC_SITE_NAME,
      kind: "website",
    });
  addVersion(site.id, "PUBLIC-SITE-VERSION-ONE", true);
  addVersion(site.id, "PUBLIC-SITE-VERSION-TWO", true);
  addVersion(site.id, "PUBLIC-SITE-VERSION-THREE", true);

  const created = createCompanyEmployee({
    companyId,
    actorId: owner.id,
    name: LIMIT_NAME,
    title: "Analyst",
    roleInstructions: "",
    departmentId: null,
    managerId: null,
    backend: "deterministic",
    allowedTools: ["files.read"],
    authority: "internal",
    spendLimitCents: clampSpendLimitCents(undefined),
  });
  limitEmployeeId = created.id;
  sessionToken = createSession({
    companyId,
    memberId: owner.id,
    userAgent: "platform-browser-check",
  }).token;

  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(
    process.execPath,
    [
      path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next"),
      "dev",
      "-p",
      String(port),
      "-H",
      "127.0.0.1",
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  server.stdout?.on("data", (chunk: Buffer) => {
    serverLog = (serverLog + chunk.toString()).slice(-8000);
  });
  server.stderr?.on("data", (chunk: Buffer) => {
    serverLog = (serverLog + chunk.toString()).slice(-8000);
  });

  let ready = false;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`next dev exited (${server.exitCode})\n${serverLog}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      /* still starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) throw new Error(`next dev did not become ready\n${serverLog}`);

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
  await stopServer();
  closeDb();
  cleanup();
});

async function openContext(viewport: ViewportSize) {
  if (unavailable) throw new Error(unavailable);
  const context = await browser!.newContext({ viewport });
  await context.addCookies([{ name: SESSION_COOKIE, value: sessionToken, url: baseUrl }]);
  const page = await context.newPage();
  page.on("dialog", (dialog) => {
    void dialog.accept();
  });
  return { context, page };
}

async function openPage(page: Page, pathname: string): Promise<void> {
  await page.goto(`${baseUrl}${pathname}`, { waitUntil: "networkidle", timeout: 120_000 });
}

test("client share links can be created, opened and revoked from Deliverables", async (t) => {
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const { context, page } = await openContext({ width: 1280, height: 900 });
  try {
    await openPage(page, "/deliverables");
    const card = page.locator(".deliverable-card").filter({ hasText: SHARE_NAME });
    await card.waitFor({ state: "visible", timeout: 30_000 });
    await card.locator('input[id^="share-label-"]').fill("Playwright review");
    await card.locator('select[id^="share-days-"]').selectOption("7");
    await card.getByRole("button", { name: "Create client link" }).click();

    const created = card.locator(".share-created input");
    await created.waitFor({ state: "visible", timeout: 30_000 });
    const url = await created.inputValue();
    assert.ok(url.startsWith(`${baseUrl}/share/`), `share link should be absolute on this site: ${url}`);

    const opened = await context.request.get(url);
    assert.equal(opened.status(), 200);
    assert.match(await opened.text(), /BROWSER-SHARE-MARKER/);

    const row = card.locator(".share-links li").filter({ hasText: "Playwright review" });
    await row.waitFor({ state: "visible", timeout: 15_000 });
    await row.getByRole("button", { name: "Revoke" }).click();
    const revoked = card.locator(".share-links li.inactive").filter({ hasText: "Playwright review" });
    await revoked.waitFor({ state: "visible", timeout: 15_000 });
    assert.match(await revoked.innerText(), /revoked/);

    const closed = await context.request.get(url);
    assert.equal(closed.status(), 404, "a revoked link must stop working");

    const failed = page.locator(".deliverable-card").filter({ hasText: FAILED_NAME });
    await failed.waitFor({ state: "visible", timeout: 15_000 });
    assert.equal(await failed.getByRole("button", { name: "Create client link" }).count(), 0);
    assert.match(await failed.innerText(), /Client sharing needs a version that passed its checks/);
  } finally {
    await context.close();
  }
});

test("public site rollback pins an older checked version and returns to newest passing", async (t) => {
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const { context, page } = await openContext({ width: 1280, height: 900 });
  try {
    await openPage(page, "/deliverables");
    const card = page.locator(".deliverable-card").filter({ hasText: PUBLIC_SITE_NAME }).first();
    await card.waitFor({ state: "visible", timeout: 30_000 });
    const version = (number: number) => card.locator(".version-list li").filter({ hasText: `v${number}` });

    await version(3).locator(".badge", { hasText: "serving" }).waitFor({ state: "visible", timeout: 15_000 });
    const before = await context.request.get(`${baseUrl}/site`);
    assert.match(await before.text(), /PUBLIC-SITE-VERSION-THREE/);

    await version(2).getByRole("button", { name: "Serve this version" }).click();
    await version(2).locator(".badge", { hasText: "serving" }).waitFor({ state: "visible", timeout: 30_000 });
    const pinned = await context.request.get(`${baseUrl}/site`);
    assert.match(await pinned.text(), /PUBLIC-SITE-VERSION-TWO/);

    await card.getByRole("button", { name: "Return to newest passing" }).click();
    await version(3).locator(".badge", { hasText: "serving" }).waitFor({ state: "visible", timeout: 30_000 });
    const after = await context.request.get(`${baseUrl}/site`);
    assert.match(await after.text(), /PUBLIC-SITE-VERSION-THREE/);
  } finally {
    await context.close();
  }
});

test("employee spending limit starts at 100K cents and can be edited in Organization", async (t) => {
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const { context, page } = await openContext({ width: 1280, height: 900 });
  try {
    await openPage(page, "/organization");
    const card = page.locator(".staff-card").filter({ hasText: LIMIT_NAME });
    await card.waitFor({ state: "visible", timeout: 30_000 });
    assert.match(await card.innerText(), /\$1,000\.00/);

    await card.getByRole("button", { name: "Edit" }).click();
    const input = card.getByLabel("Spending limit in cents");
    assert.equal(await input.inputValue(), "100000");

    await input.fill("-5");
    await card.getByRole("button", { name: "Save" }).click();
    await card.getByText("Enter a whole number of cents.").waitFor({ state: "visible", timeout: 5_000 });

    await input.fill("250000");
    await card.getByRole("button", { name: "Save" }).click();
    await card.getByText("$2,500.00").waitFor({ state: "visible", timeout: 30_000 });
    assert.equal(getEmployee(companyId, limitEmployeeId)?.spendLimitCents, 250_000);

    await openPage(page, "/organization");
    const reloaded = page.locator(".staff-card").filter({ hasText: LIMIT_NAME });
    await reloaded.getByText("$2,500.00").waitFor({ state: "visible", timeout: 20_000 });
  } finally {
    await context.close();
  }
});

test("new pages fit desktop and phone screens without horizontal overflow", async (t) => {
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const views: { name: string; viewport: ViewportSize }[] = [
    { name: "desktop", viewport: { width: 1440, height: 900 } },
    { name: "phone", viewport: { width: 375, height: 667 } },
  ];
  for (const view of views) {
    const { context, page } = await openContext(view.viewport);
    try {
      for (const route of ["/deliverables", "/insights", "/admin", "/organization"]) {
        await openPage(page, route);
        const layout = await page.evaluate(() => ({
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
        }));
        assert.ok(
          layout.scrollWidth <= layout.clientWidth + 1,
          `${view.name} ${route} overflows horizontally (${layout.scrollWidth} > ${layout.clientWidth})`,
        );
      }

      await openPage(page, "/admin");
      const stack = page
        .locator(".panel")
        .filter({ has: page.locator("h2", { hasText: "AI platform stack" }) })
        .first();
      await stack.waitFor({ state: "visible", timeout: 15_000 });
      assert.match(await stack.innerText(), /OpenMaus controller/);

      await openPage(page, "/organization");
      const card = page.locator(".staff-card").filter({ hasText: LIMIT_NAME });
      await card.waitFor({ state: "visible", timeout: 20_000 });
      await card.getByRole("button", { name: "Edit" }).click();
      const box = await card.evaluate((element) => {
        const cardRect = element.getBoundingClientRect();
        const input = element.querySelector<HTMLInputElement>('input[aria-label="Spending limit in cents"]');
        if (!input) return null;
        const inputRect = input.getBoundingClientRect();
        return {
          cardLeft: Math.round(cardRect.left),
          cardRight: Math.round(cardRect.right),
          inputLeft: Math.round(inputRect.left),
          inputRight: Math.round(inputRect.right),
        };
      });
      assert.ok(box, "spending limit input is visible");
      assert.ok(
        box!.inputLeft >= box!.cardLeft - 1 && box!.inputRight <= box!.cardRight + 1,
        `${view.name}: spending limit editor fits inside its card`,
      );
    } finally {
      await context.close();
    }
  }
});
