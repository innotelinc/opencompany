import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chromium, type Browser } from "playwright";

const css = fs.readFileSync(path.join(process.cwd(), "src/app/globals.css"), "utf8");

const CASES = [
  { name: "desktop 1440x900", width: 1440, height: 900, minChatHeight: 300 },
  { name: "phone 375x667", width: 375, height: 667, minChatHeight: 180 },
];

function fixtureHtml(): string {
  const metric = (label: string, value: string, hint: string) => `
    <div class="panel tight">
      <div class="metric">
        <span class="label">${label}</span>
        <span class="value">${value}</span>
        <span class="hint">${hint}</span>
      </div>
    </div>`;
  const lowerPanel = (title: string) => `
    <section class="panel">
      <div class="panel-head"><h2>${title}</h2><span class="hint">Open</span></div>
      <p class="small muted">A representative dashboard panel with enough content to confirm it can be reached.</p>
      <p class="small muted">Second line of panel content for layout height.</p>
      <p class="small muted">Third line of panel content for layout height.</p>
    </section>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>${css}</style>
</head>
<body>
  <div class="shell">
    <aside class="sidebar">
      <a class="brand" href="#">
        <span class="brand-mark">C</span>
        <span>
          <span class="brand-name">OPENco.</span><br>
          <span class="brand-sub">by Innotel Labs</span>
        </span>
      </a>
      <nav class="nav">
        <a href="#" data-active="true">Boardroom</a>
        <a href="#">Organization</a>
        <a href="#">Company setup</a>
        <a href="#">Projects</a>
        <a href="#">Computers</a>
        <a href="#">Knowledge</a>
        <a href="#">Decisions <span class="nav-count">1</span></a>
        <a href="#">Administration</a>
        <a href="#">Public site ↗</a>
      </nav>
      <div class="sidebar-foot">
        <span>OPENco. · <span class="badge ok">LIVE</span></span>
        <span class="tiny">Worker alive (5s)</span>
        <span class="tiny">Backend: llm · owner owner@example.test</span>
      </div>
    </aside>
    <main class="main">
      <div class="live-strip" role="status">
        <span class="live-dot on"></span>
        <span class="live-label">Live</span>
        <span class="live-metrics">
          <span>0 working</span><span>0 running</span><span>0 open</span><span>10 done</span>
        </span>
        <span class="live-event"><span class="live-event-text">Avery: Successfully completed independent verification review of the live website and verified the report against all acceptance criteria.</span></span>
        <span class="live-state"><span class="badge ok">Worker live</span></span>
      </div>
      <div class="dashboard">
        <div class="dashboard-screen">
          <header class="page-head">
            <div>
              <p class="eyebrow">Boardroom · Darnel Hunter, chair</p>
              <h1>Innotel Labs</h1>
              <p>Design innovative technology.</p>
            </div>
            <div class="row">
              <span class="badge ok">LIVE agent work</span>
              <span class="badge ok">Worker running</span>
            </div>
          </header>
          <div class="grid four">
            ${metric("Active goals", "0", "0 total")}
            ${metric("Work in flight", "0", "10 task(s) completed")}
            ${metric("Spend recorded", "0.12", "this month 0.12 · 1000.00 USD/yr budget")}
            ${metric("Needs your decision", "0", "Nothing waiting")}
          </div>
          <section class="panel chat-panel">
            <div class="panel-head"><h2>Chat with the company</h2><span class="hint">CopilotKit</span></div>
            <div class="chat-wrap">
              <div class="copilotKitChat">
                <div class="copilotKitChatBody">
                  <div class="copilotKitMessages">
                    <div class="copilotKitMessagesContainer">
                      <div class="copilotKitMessage">I'm Dean, your company interface. Ask what the team is doing or submit a brief.</div>
                    </div>
                  </div>
                  <div class="copilotKitInputContainer">
                    <div class="copilotKitInput"><textarea placeholder="Type a message..."></textarea></div>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>
        <div class="grid two dashboard-lower">
          <div class="stack">
            ${lowerPanel("Owner console")}
            ${lowerPanel("Decisions awaiting the owner")}
            ${lowerPanel("Current operations")}
            ${lowerPanel("Latest CEO operating report")}
          </div>
          <div class="stack">
            ${lowerPanel("Activity")}
            ${lowerPanel("Goals")}
          </div>
        </div>
      </div>
    </main>
  </div>
</body>
</html>`;
}

let browser: Browser | null = null;

test.after(async () => {
  await browser?.close();
});

test("the dashboard chat fits desktop and phone screens without page scrolling", async (t) => {
  try {
    // PLAYWRIGHT_CHROMIUM_EXECUTABLE lets a workstation use an already installed
    // Chromium when its revision differs from the one this Playwright expects.
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  } catch (error) {
    if (process.env.CI) throw error;
    t.skip(`Chromium is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  for (const view of CASES) {
    const context = await browser.newContext({
      viewport: { width: view.width, height: view.height },
    });
    const page = await context.newPage();
    await page.setContent(fixtureHtml(), { waitUntil: "load" });

    const result = await page.evaluate(() => {
      const dashboard = document.querySelector(".dashboard") as HTMLElement | null;
      const panel = document.querySelector(".chat-panel") as HTMLElement | null;
      const chat = document.querySelector(".chat-wrap") as HTMLElement | null;
      const input = document.querySelector(".chat-wrap textarea") as HTMLElement | null;
      const lower = document.querySelector(".dashboard-lower") as HTMLElement | null;
      if (!dashboard || !panel || !chat || !input || !lower) {
        throw new Error("dashboard layout fixture is incomplete");
      }
      window.scrollTo(0, 0);
      dashboard.scrollTop = 0;
      const pageRoot = document.documentElement;
      const panelRect = panel.getBoundingClientRect();
      const chatRect = chat.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      const before = {
        pageHeight: pageRoot.scrollHeight,
        pageWidth: pageRoot.scrollWidth,
        viewportHeight: window.innerHeight,
        viewportWidth: window.innerWidth,
        dashboardClientHeight: dashboard.clientHeight,
        dashboardScrollHeight: dashboard.scrollHeight,
        panelTop: panelRect.top,
        panelBottom: panelRect.bottom,
        chatHeight: chatRect.height,
        inputTop: inputRect.top,
        inputBottom: inputRect.bottom,
      };
      dashboard.scrollTop = dashboard.scrollHeight;
      const lastPanel = [...document.querySelectorAll(".dashboard-lower .panel")].at(-1) as
        | HTMLElement
        | undefined;
      const lastRect = lastPanel?.getBoundingClientRect();
      return {
        ...before,
        lastPanelVisible: Boolean(lastRect && lastRect.top < window.innerHeight && lastRect.bottom > 0),
        pageScrollY: window.scrollY,
      };
    });

    assert.ok(
      result.pageHeight <= result.viewportHeight + 1,
      `${view.name}: the page must not scroll vertically (${result.pageHeight} > ${result.viewportHeight})`,
    );
    assert.ok(
      result.pageWidth <= result.viewportWidth + 1,
      `${view.name}: the page must not overflow horizontally (${result.pageWidth} > ${result.viewportWidth})`,
    );
    assert.ok(
      result.panelTop >= 0 && result.panelBottom <= result.viewportHeight + 1,
      `${view.name}: the chat panel must fit inside the screen (${result.panelTop}–${result.panelBottom} in ${result.viewportHeight})`,
    );
    assert.ok(
      result.chatHeight >= view.minChatHeight,
      `${view.name}: chat height ${result.chatHeight}px is below the usable minimum ${view.minChatHeight}px`,
    );
    assert.ok(
      result.inputTop >= 0 && result.inputBottom <= result.viewportHeight + 1,
      `${view.name}: the chat input must fit inside the screen`,
    );
    assert.ok(
      result.dashboardScrollHeight > result.dashboardClientHeight,
      `${view.name}: lower dashboard panels must be reachable by internal scrolling`,
    );
    assert.ok(result.lastPanelVisible, `${view.name}: the last lower panel must be reachable`);
    assert.equal(result.pageScrollY, 0, `${view.name}: scrolling inside the dashboard must not move the page`);

    await context.close();
  }
});
