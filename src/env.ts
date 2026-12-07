// Loads .env (ANTHROPIC_API_KEY, BOT_* settings) if there is one. Not needed
// after `ant auth login`. Import this first so the settings are in place
// before src/config.ts reads them.
try {
  process.loadEnvFile();
} catch {
  // no .env file: fine
}
