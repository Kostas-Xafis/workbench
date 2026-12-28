import { dirname, join } from "node:path";

// Only exposed to the two modules that describe the server to the user.
const execPath = join(dirname(process.argv[1]), "local-server");
export const serverProcess = {
	pid: Number(process.env.WB_SERVER_PID),
	env: process.env,
	execPath,
	argv: [execPath, process.argv[1], "--server", ...(process.env.WB_SERVER_LAN === "1" ? ["--lan"] : [])],
};
