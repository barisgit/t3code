// Electron sets defaultApp only when it runs an app by path, as in development.
if (!process.defaultApp) {
  delete process.env.VITE_DEV_SERVER_URL;
  delete process.env.T3CODE_PORT;
}
require("./compileCache.cjs");
require("./main.cjs");
