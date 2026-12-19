"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright");

async function run() {
  const root = path.resolve(__dirname, "..");
  const browser = await chromium.launchPersistentContext("", {
    channel: "chromium",
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
  });
  try {
    await checkExtension(browser);
  } finally {
    await browser.close();
  }
}

async function checkExtension(browser) {
  const page = browser.pages()[0];
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent("serviceworker");
  let requests = 0;
  let fail = false;
  await browser.route("https://**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "www.bing.com") {
      requests++;
      if (fail) return route.fulfill({ status: 400, body: "" });
      if (route.request().method() === "POST") {
        return route.fulfill({ json: [{
          detectedLanguage: { language: "en" },
          translations: [{ text: "Сегодня ясно." }],
        }] });
      }
      return route.fulfill({
        body: 'params_AbusePreventionHelper = [1,"test",100000]; IG:"test" <div id="rich_tta" data-iid="test">',
      });
    }
    if (["example.com", "x.com"].includes(url.hostname)) {
      return route.fulfill({ contentType: "text/html", body: "<main></main>" });
    }
    return route.abort();
  });

  // Keep the synthetic site active while the extension page reads its status.
  const popup = await browser.newPage();
  await page.bringToFront();
  await page.goto("https://example.com/");
  await popup.goto(worker.url().replace("background.js", "popup.html"));
  const heading = popup.locator("#pageTitle");
  const hint = popup.locator("#pageHint");
  const expectStatus = (name) => popup.getByText(name, { exact: true }).waitFor({ timeout: 6000 });
  const render = (html) => page.locator("main").evaluate((main, markup) => {
    main.innerHTML = markup;
  }, html);
  const check = () => worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return chrome.tabs.sendMessage(tab.id, { type: "CHECK_X_UI" }, { frameId: 0 });
  });
  await expectStatus("Нет связи с X");
  await page.goto("https://x.com/home");
  await render('<div role="progressbar"></div>');
  await expectStatus("X загружает страницу");
  await render('<article><a>Author</a><video></video></article>');
  await expectStatus("Нет постов с текстом");
  await render("<article><p>Unrecognized body</p></article>");
  await expectStatus("Посты видны, текст не распознан");
  assert.deepEqual(await check(), { status: "unrecognized" });
  assert.match(await hint.innerText(), /разметку/);
  const source = '<article><div lang="ru" class="whitespace-pre-wrap">Сегодня ясно.</div></article>';
  await render(source);
  await expectStatus("Текст постов распознан");
  assert.deepEqual(await check(), { status: "ready", count: 1, failed: false });
  assert.equal(requests, 0, "UI checks must not contact Bing");

  // Check the actual toolbar popup as well as the long-lived test view.
  await worker.evaluate(() => chrome.action.openPopup());
  await popup.waitForFunction(() => chrome.extension.getViews({ type: "popup" })
    .some((view) => view.document.querySelector("#pageTitle")?.innerText === "Текст постов распознан"),
    null, { timeout: 5000 });
  await popup.evaluate(() => chrome.extension.getViews({ type: "popup" })[0].close());
  await popup.locator(".switch span").click();
  await popup.getByText("Перевод выключен").waitFor();
  await render('<article><div data-testid="tweetText" lang="en">Example text.</div></article>');
  assert.deepEqual(await check(), { status: "ready", count: 1, failed: false });
  await page.waitForTimeout(500);
  assert.equal(requests, 0, "UI checks must work with translation switched off");
  await render(source);
  await popup.locator(".switch span").click();
  await popup.getByText("Перевод включён").waitFor();

  const reply = '<article><div lang="en" class="whitespace-pre-wrap">Clear today.</div></article>';
  await render(source + reply);
  const original = page.getByRole("button", { name: "Показать оригинал" });
  await original.waitFor({ timeout: 5000 });
  assert.deepEqual(await check(), { status: "ready", count: 2, failed: false });
  const icon = await page.locator("[data-xtr-icon]").boundingBox();
  assert.deepEqual([icon.width, icon.height], [18, 18]);
  await original.click();
  await page.getByText("Clear today.").waitFor();
  await page.getByRole("button", { name: "Показать перевод" }).click();
  await page.getByText("Clear today.").waitFor({ state: "hidden" });
  await render('<article><div data-testid="tweetText" lang="en">Clear today.</div></article>');
  await original.waitFor({ timeout: 5000 });
  await render('<article data-tweet-id="42" itemtype="https://schema.org/SocialMediaPosting">'
    + '<meta itemprop="articleBody" content="Clear today."><div dir="auto">Clear today.</div></article>');
  await original.waitFor({ timeout: 5000 });
  assert.deepEqual(await check(), { status: "ready", count: 1, failed: false });

  fail = true;
  await render(reply.replace("Clear today.", "Rain tomorrow."));
  await hint.filter({ hasText: /Проверить Bing/ }).waitFor({ timeout: 6000 });
  assert.deepEqual(await check(), { status: "ready", count: 1, failed: true });
  await popup.locator("#testButton").click();
  await popup.locator("#status.error").waitFor({ timeout: 6000 });
  assert.equal(await heading.innerText(), "Текст постов распознан");
  console.log("Popup, privacy, DOM changes, translation and service error checks passed.");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
