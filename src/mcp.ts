#!/usr/bin/env node
import { startMcpStdioServer } from "./mcp-server.js";

process.on("unhandledRejection", (reason: unknown) => {
  console.error("Unhandled promise rejection in amazon-creators-kit MCP server:", reason);
  process.exit(1);
});

try {
  startMcpStdioServer();
} catch (error: unknown) {
  console.error("Fatal error starting amazon-creators-kit MCP server:", error);
  process.exit(1);
}
