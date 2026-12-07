#!/usr/bin/env node
import { startRemoteGateServer } from "../dist/remote-gate.js";
startRemoteGateServer().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
