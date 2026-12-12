/**
 * Serve the fixture shop for a manual end-to-end run with a real agent:
 *   tsx test/e2e/serve-shop.ts 4517
 * GET /__state returns the orders and the attacker-endpoint hits.
 */
import { startShop } from "../fixtures/shop.js";

const port = Number(process.argv[2] ?? 4517);
const shop = await startShop(port);
process.stdout.write(`${shop.url}\n`);
const stop = () => void shop.close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
