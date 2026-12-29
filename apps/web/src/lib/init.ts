import {
  bindThemeParamsCssVars,
  emitEvent,
  init,
  isMiniAppDark,
  isMiniAppMounted,
  miniAppBackgroundColorRGB,
  mockTelegramEnv,
  mountBackButton,
  mountClosingBehavior,
  mountMainButton,
  mountMiniAppSync,
  mountSecondaryButton,
  mountSettingsButton,
  mountSwipeBehavior,
  restoreInitData,
  retrieveLaunchParams,
  setDebug,
  themeParamsState,
  viewport,
} from "@telegram-apps/sdk-react";
import type { ThemeParams } from "@telegram-apps/sdk-react";

export interface InitOptions {
  debug?: boolean;
  mockForMacOS?: boolean;
}

/**
 * Initializes the Telegram Mini App and configures its dependencies.
 */
export function initTMA(): void {
  const launchParams = retrieveLaunchParams();
  const { tgWebAppPlatform: platform } = launchParams;

  const debug = (launchParams.tgWebAppStartParam ?? "").includes("debug") || process.env.NODE_ENV === "development";
  const mockForMacOS = platform === "macos";

  // Set @telegram-apps/sdk-react debug mode and initialize it
  setDebug(debug);
  init();

  // Handle macOS-specific Telegram client bugs
  if (mockForMacOS) {
    let firstThemeSent = false;
    mockTelegramEnv({
      onEvent(event, next) {
        if (event[0] === "web_app_request_theme") {
          let tp: ThemeParams = {};

          if (firstThemeSent) {
            tp = themeParamsState();
          } else {
            firstThemeSent = true;
            tp ||= retrieveLaunchParams().tgWebAppThemeParams;
          }

          emitEvent("theme_changed", { theme_params: tp });

          return;
        }

        if (event[0] === "web_app_request_safe_area") {
          emitEvent("safe_area_changed", {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
          });

          return;
        }

        next();
      },
    });
  }

  if (mountMiniAppSync.isAvailable()) {
    mountMiniAppSync();
    bindThemeParamsCssVars();
  }

  mountComponents();

  restoreInitData();
}

export function syncTheme(): void {
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

  const apply = () => {
    const hasTelegramTheme = isMiniAppMounted() && miniAppBackgroundColorRGB() !== undefined;
    document.documentElement.classList.toggle("dark", hasTelegramTheme ? isMiniAppDark() : systemDark.matches);
  };

  apply();
  systemDark.addEventListener("change", apply);

  // Subscribe to both: isMiniAppDark lags behind miniAppBackgroundColorRGB
  // inside @telegram-apps/signals on light-to-dark transitions, while
  // empty-to-light transitions only change miniAppBackgroundColorRGB.
  if (isMiniAppMounted()) {
    isMiniAppDark.sub(apply);
    miniAppBackgroundColorRGB.sub(apply);
  }
}

/**
 * Mount all available Telegram components
 */
function mountComponents(): void {
  mountBackButton.ifAvailable();
  mountMainButton.ifAvailable();
  mountSettingsButton.ifAvailable();
  mountSwipeBehavior.ifAvailable();
  mountClosingBehavior.ifAvailable();
  mountSecondaryButton.ifAvailable();

  void viewport.mount.ifAvailable();
  viewport.bindCssVars.ifAvailable();
  viewport.expand.ifAvailable();
}
