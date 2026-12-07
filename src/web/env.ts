// Loads .env, then the web UI's defaults. Imported first by server.ts, so
// these are set before CopilotKit's modules read them.
import "../env.js";

// CopilotKit's runtime sends usage telemetry to CopilotKit unless this is set.
// Off by default; put COPILOTKIT_TELEMETRY_DISABLED=false in .env to allow it.
process.env.COPILOTKIT_TELEMETRY_DISABLED ??= "true";
