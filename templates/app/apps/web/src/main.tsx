import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { appName } from "./store-links";

// Set as text, so a name with markup in it is only ever shown, never read as markup.
document.title = appName;
const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
