/**
 * Unit-project setup (wired via vitest.config.ts setupFiles). dotenv loads the
 * repo .env (which may set GATE_PROXY) at clients.ts import time. Setting ''
 * here creates the own-property first, so dotenv will not overwrite it —
 * otherwise nock-mocked public reads are CONNECT-tunneled to the real local proxy.
 */
process.env.GATE_PROXY = '';
// Same for the background DIRECT route (PUBLIC_MARKET_DATA_*); tests needing it use vi.stubEnv.
process.env.PUBLIC_MARKET_DATA_PROXY = '';
process.env.PUBLIC_MARKET_DATA_DIRECT_HOSTS = '';
