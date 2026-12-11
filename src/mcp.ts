#!/usr/bin/env node
import { startMcpStdioServer } from "./mcp-server.js";

try {
  startMcpStdioServer();
} catch (error: unknown) {
  console.error("Fatal error starting amazon-creators-kit MCP server:", error);
  process.exit(1);
}
