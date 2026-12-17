import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { catalog } from "@example/catalog/client";
import { shopBreakpoints } from "@example/catalog/theme";
import { ViewdatProvider, ViewdatView, createClient, type ViewDefaults } from "@viewdat/react-dom";
import { viewTransitions } from "@viewdat/react-dom/animate";
import { ViewdatRouteScreen, useReactRouterAdapter } from "@viewdat/react-dom/react-router";
import { connectDevtools } from "@viewdat/devtools/bridge";
import { actions, registry, theme } from "./registry.js";
import { ToastHost } from "./toast.js";
import "./styles.css";

const client = createClient({
  baseUrl: import.meta.env.VITE_VIEWDAT_URL ?? "http://localhost:8787",
  catalog,
  appVersion: "1.0.0",
  // The widths behind `$env.breakpoint` (the home page's aside is hidden below md): std's, so the layout and \`visible\` agree.
  breakpoints: shopBreakpoints,
  // Progressive views (the home page's recommendations) and live channels (the cart).
  streaming: { progressive: true, channels: true },
  onDiagnostic: (d) => console.warn(`[viewdat] ${d.code}: ${d.message}`),
});

// Development only (a no-op in production builds, and when `viewdat devtools` isn't running).
connectDevtools(client, { name: "web example" });

// `animate` hints in server ops (a removed cart item) run as View Transitions, unless the user prefers reduced motion.
const animator = viewTransitions();

const viewDefaults: ViewDefaults = {
  loading: <div className="loading">Loading…</div>,
  error: (err, retry) => (
    <div className="error" role="alert">
      <p>{err.kind === "not_found" ? "Page not found." : `Something went wrong (${err.message}).`}</p>
      <button type="button" onClick={retry}>
        Retry
      </button>
    </div>
  ),
};

/**
 * The home route: a region (hand-written chrome with the server's promo view embedded in it) above the server's `/`
 * screen. The promo answers 204 once the cart has a promo applied, and the region then renders nothing.
 */
function Home() {
  return (
    <>
      <header className="home-header">
        <ViewdatView path="/regions/promo" />
      </header>
      <ViewdatRouteScreen />
    </>
  );
}

function App() {
  const navigation = useReactRouterAdapter();
  return (
    // Loading and error UI for every view, including the ones presented as modal/sheet dialogs.
    <ViewdatProvider
      client={client}
      registry={registry}
      theme={theme}
      actions={actions}
      navigation={navigation}
      viewDefaults={viewDefaults}
      animator={animator}
    >
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="*" element={<ViewdatRouteScreen />} />
      </Routes>
      <ToastHost />
    </ViewdatProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
