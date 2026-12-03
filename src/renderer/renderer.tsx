import { createRoot } from "react-dom/client";
import { App, SettingsApp } from "./app";
import "@xterm/xterm/css/xterm.css";

const host = document.getElementById("root");
if (!host) throw new Error("Missing renderer root");
const root = createRoot(host);
const settings = location.pathname === "/settings.html";
if (settings) document.documentElement.classList.add("settings-window");
root.render(settings ? <SettingsApp /> : <App />);
window.addEventListener(
  "beforeunload",
  () => {
    root.unmount();
  },
  { once: true },
);
