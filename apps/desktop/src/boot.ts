process.env.T3CODE_DISABLE_AUTO_UPDATE = "true";
delete process.env.VITE_DEV_SERVER_URL;
delete process.env.T3CODE_PORT;
require("./compileCache.cjs");
require("./main.cjs");
