delete process.env.VITE_DEV_SERVER_URL;
delete process.env.T3CODE_PORT;
require("./compileCache.cjs");
require("./main.cjs");
