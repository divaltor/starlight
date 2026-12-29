import { StartClient } from "@tanstack/react-start/client";
import { hydrateRoot } from "react-dom/client";
import { initTMA, syncTheme } from "@/lib/init";
import { mockEnv } from "@/lib/mock-env";

// One-time TMA initialization on client hydration
async function initializeClient() {
  try {
    // Set up mock environment for development
    await mockEnv();

    // Initialize TMA with all components
    initTMA();

    console.log("✅ TMA client initialization completed");
  } catch (error) {
    if (process.env.NODE_ENV !== "development") {
      return;
    }

    console.error("TMA client initialization failed", { error });
  }
}

// Initialize TMA and sync color scheme before hydrating
await initializeClient();

syncTheme();

hydrateRoot(document, <StartClient />);
