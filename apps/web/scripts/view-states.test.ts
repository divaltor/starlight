import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { z } from "zod";

// Run against the web dev server so client.tsx uses the real mock-env.ts Telegram environment.
// bun test apps/web/scripts/view-states.test.ts
const origin = "http://localhost:3001";
const buttonHarness = new URL(`../.view-state-buttons-${crypto.randomUUID()}.tsx`, import.meta.url);
const buttonHarnessPath = `/${buttonHarness.pathname.split("/").at(-1)}`;

const rpcFailures: Record<string, string> = {
  "profiles/get": "Profile unavailable",
  "tweets/list": "Feed unavailable",
  "tweets/search": "Search unavailable",
  "cookies/save": "Save unavailable",
  "cookies/delete": "Delete unavailable",
  "profiles/visibility": "Visibility unavailable",
};

const rpc = {
  scenario: "cookies",
  profileError: false,
  hold: false,
  held: Promise.withResolvers<() => void>(),
};

const requestPaused = z.object({
  method: z.literal("Fetch.requestPaused"),
  params: z.object({ requestId: z.string(), request: z.object({ url: z.string() }) }),
});

let devtools: WebSocket;
let devtoolsCommands = 0;

beforeAll(async () => {
  await Bun.write(
    buttonHarness,
    `
    import { createElement, useEffect } from "react";
    import { createRoot } from "react-dom/client";
    import { RouterContextProvider } from "@tanstack/react-router";
    import { mainButton, secondaryButton, emitEvent } from "@telegram-apps/sdk-react";
    import { useTelegramButtons } from "@/hooks/use-telegram-buttons";
    function Harness() {
      const manager = useTelegramButtons();
      useEffect(() => { Object.assign(window, { buttonFixture: { manager, mainButton, secondaryButton, emitEvent, clicks: 0 } }); }, [manager]);
      return null;
    }
    export function mount(router) {
      const container = document.createElement("div");
      document.body.append(container);
      createRoot(container).render(createElement(RouterContextProvider, { router }, createElement(Harness)));
    }
  `,
  );
  await browser("open", "about:blank");
  devtools = new WebSocket(await browser("get", "cdp-url"));
  const opened = Promise.withResolvers<Event>();
  devtools.addEventListener("open", opened.resolve, { once: true });
  await opened.promise;
  devtools.addEventListener("message", serveRpcFixture);
  sendDevtools("Fetch.enable", { patterns: [{ urlPattern: "*/api/rpc/*" }] });

  // Vite compiles each route and the harness on first request; pay that once here, not inside every test.
  await browser("open", `${origin}/app`);
  await browser("wait", "h1");
  await browser("open", `${origin}/settings`);
  await browser("wait", "#profile-visibility");
  await browser("eval", `import('${buttonHarnessPath}').then(() => true)`);
}, 60_000);

beforeEach(() => {
  rpc.scenario = "cookies";
  rpc.profileError = false;
  rpc.hold = false;
  rpc.held = Promise.withResolvers();
});

afterAll(async () => {
  devtools.close();
  await browser("close");
  await Bun.file(buttonHarness).delete();
});

test.each(["mainButton", "secondaryButton"] as const)(
  "test_%s_state_controls_visibility_enablement_and_actions",
  async (button) => {
    await browser("open", `${origin}/settings`);
    await browser("wait", "#profile-visibility");
    await browser("eval", `import('${buttonHarnessPath}').then(m => m.mount(window.__TSR_ROUTER__))`);
    await browser("wait", "--fn", "Boolean(window.buttonFixture)");
    await browser(
      "eval",
      `window.buttonFixture.manager.updateConfig({ ${button}: { state: 'visible', text: 'Fixture', action: { type: 'callback', payload: () => window.buttonFixture.clicks++ } } })`,
    );
    await browser(
      "wait",
      "--fn",
      `window.buttonFixture.${button}.isVisible() && window.buttonFixture.${button}.isEnabled()`,
    );
    const clickEvent = button === "mainButton" ? "main_button_pressed" : "secondary_button_pressed";
    await browser("eval", `window.buttonFixture.emitEvent('${clickEvent}')`);
    expect(await browser("eval", "window.buttonFixture.clicks")).toBe("1");
    await browser(
      "eval",
      `window.buttonFixture.manager.updateConfig({ ${button}: { state: 'disabled', text: 'Fixture', action: { type: 'callback', payload: () => window.buttonFixture.clicks++ } } })`,
    );
    await browser(
      "wait",
      "--fn",
      `!window.buttonFixture.${button}.isEnabled() || !window.buttonFixture.${button}.isVisible()`,
    );
    expect(await browser("eval", `window.buttonFixture.${button}.isVisible()`)).toBe("true");
    expect(await browser("eval", `window.buttonFixture.${button}.isEnabled()`)).toBe("false");
    await browser("eval", `window.buttonFixture.emitEvent('${clickEvent}')`);
    expect(await browser("eval", "window.buttonFixture.clicks")).toBe("1");
    await browser("eval", `window.buttonFixture.manager.updateConfig({ ${button}: { state: 'hidden' } })`);
    await browser("wait", "--fn", `!window.buttonFixture.${button}.isVisible()`);
  },
);

test("test_search_failure_is_not_an_empty_result_and_keeps_search_available", async () => {
  rpc.scenario = "search-error";
  await browser("open", `${origin}/app?q=broken`);
  await browser("wait", "h1");
  expect(await browser("eval", "document.querySelector('h1').textContent")).toBe('"Search failed"');
  expect(await browser("eval", "document.body.textContent.includes('Search unavailable')")).toBe("true");
  expect(await browser("eval", "document.body.textContent.includes('No search results')")).toBe("false");
  expect(await browser("eval", "document.querySelector('button[type=submit]').disabled")).toBe("false");
});

test("test_inactive_feed_failure_does_not_replace_search_results", async () => {
  rpc.scenario = "feed-error";
  await browser("open", `${origin}/app?q=empty`);
  await browser("wait", "--text", "No search results");
  expect(await browser("eval", "document.body.textContent.includes('Failed to load tweets')")).toBe("false");
});

test("test_settings_navigation_failure_is_rendered_by_the_settings_view", async () => {
  await browser("open", `${origin}/app`);
  await browser("wait", "--text", "Your feed is empty.");
  rpc.profileError = true;
  await browser(
    "eval",
    "import('/src/utils/orpc.ts').then(m => m.queryClient.removeQueries({ queryKey: ['profile'] }))",
  );
  await browser("eval", "window.__TSR_ROUTER__.navigate({ to: '/settings' })");
  await browser(
    "wait",
    "--fn",
    "document.body.textContent.includes('Failed to load settings') || document.body.textContent.includes('Something went wrong')",
  );
  expect(await browser("eval", "document.body.textContent.includes('Failed to load settings')")).toBe("true");
});

test.each([
  ["cookies", "Your feed is empty.", false],
  ["no-cookies", "Set up your authentication cookies", true],
] as const)("test_empty_feed_guidance_matches_%s", async (scenario, message, offersSetup) => {
  rpc.scenario = scenario;
  await browser("open", `${origin}/app`);
  await browser("wait", "h1");
  expect(await browser("eval", `document.body.textContent.includes(${JSON.stringify(message)})`)).toBe("true");
  expect(await browser("eval", "document.body.textContent.includes('Set up your authentication cookies')")).toBe(
    String(offersSetup),
  );
});

test.each([
  ["save", "no-cookies", "button[type=submit]", "Save unavailable"],
  ["delete", "cookies", "button:has(svg)", "Delete unavailable"],
  ["visibility", "cookies", "[role=switch]", "Visibility unavailable"],
] as const)(
  "test_settings_%s_failure_is_visible_and_pending_blocks_edits",
  async (operation, scenario, selector, message) => {
    rpc.scenario = scenario;
    await browser("open", `${origin}/settings`);
    await browser("wait", "#profile-visibility");
    rpc.hold = true;

    if (operation === "save") await browser("fill", "#new-cookies", "fixture-cookies");
    await browser("click", selector);
    const release = await rpc.held.promise;
    expect(await browser("eval", "document.querySelector('#profile-visibility').disabled")).toBe("true");
    expect(
      await browser(
        "eval",
        "Array.from(document.querySelectorAll('main button, main textarea')).every(el => el.disabled)",
      ),
    ).toBe("true");
    release();
    await browser("wait", "--text", message);
    expect(await browser("eval", "document.querySelector('#profile-visibility').disabled")).toBe("false");
  },
);

test("test_failed_profile_refresh_replaces_cached_settings_and_retry_recovers", async () => {
  await browser("open", `${origin}/settings`);
  await browser("wait", "#profile-visibility");
  rpc.profileError = true;
  await browser(
    "eval",
    "import('/src/utils/orpc.ts').then(m => m.queryClient.invalidateQueries({ queryKey: ['profile'] }))",
  );
  expect(await browser("eval", "document.body.textContent.includes('Failed to load settings')")).toBe("true");
  expect(await browser("eval", "Boolean(document.querySelector('#profile-visibility'))")).toBe("false");
  rpc.profileError = false;
  await browser("find", "role", "button", "click", "--name", "Retry");
  await browser("wait", "#profile-visibility");
  expect(await browser("eval", "document.body.textContent.includes('Failed to load settings')")).toBe("false");
});

async function browser(...args: string[]) {
  const result = Bun.spawn(["agent-browser", "--session", "view-regression", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(result.stdout).text(),
    new Response(result.stderr).text(),
    result.exited,
  ]);

  if (exitCode !== 0) throw new Error(stderr + stdout);

  return stdout.trim();
}

function sendDevtools(method: string, params: Record<string, string | number | object[]>) {
  devtoolsCommands += 1;
  devtools.send(JSON.stringify({ id: devtoolsCommands, method, params }));
}

// Chrome pauses every /api/rpc/ request at the network layer and the test answers it,
// so the page runs its real fetch and oRPC client.
function serveRpcFixture(event: MessageEvent) {
  const message = requestPaused.safeParse(JSON.parse(String(event.data)));

  if (!message.success) return;

  const { requestId } = message.data.params;
  const procedure = new URL(message.data.params.request.url).pathname.replace("/api/rpc/", "");

  const fulfill = (responseCode: number, json: string) => {
    sendDevtools("Fetch.fulfillRequest", {
      requestId,
      responseCode,
      responseHeaders: [{ name: "content-type", value: "application/json" }],
      body: btoa(`{"json":${json}}`),
    });
  };

  if (procedure === "profiles/get" && !rpc.profileError) {
    fulfill(
      200,
      JSON.stringify({
        user: { username: "fixture", isPublic: false },
        hasValidCookies: rpc.scenario !== "no-cookies",
      }),
    );

    return;
  }

  if (procedure === "tweets/list" && rpc.scenario !== "feed-error") {
    fulfill(200, JSON.stringify({ tweets: [], nextCursor: null }));

    return;
  }

  if (procedure === "tweets/search" && rpc.scenario !== "search-error") {
    fulfill(200, JSON.stringify({ results: [], nextCursor: null }));

    return;
  }

  const fail = () => {
    if (!(procedure in rpcFailures)) {
      sendDevtools("Fetch.failRequest", { requestId, errorReason: "Failed" });

      return;
    }

    fulfill(
      500,
      JSON.stringify({ defined: false, code: "INTERNAL_SERVER_ERROR", status: 500, message: rpcFailures[procedure] }),
    );
  };

  if (rpc.hold) {
    rpc.held.resolve(fail);

    return;
  }

  fail();
}
