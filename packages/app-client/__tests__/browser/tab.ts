/** The script of a second browser tab, whose window a test drives from its own tab. */
import { openOfflineData } from "../../src/browser/client.js";

declare global {
  interface Window {
    openOfflineData?: typeof openOfflineData;
  }
}

window.openOfflineData = openOfflineData;
