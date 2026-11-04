import { config } from "dotenv";
config({ override: true, quiet: true });
const { openDb } = await import("./db.mjs");
const { createApp } = await import("./app.mjs");
const { startPreprintWorker } = await import("./preprint-worker.mjs");
const { startMetadataWorker } = await import("./metadata-worker.mjs");
const host = process.env.HOST || "127.0.0.1",
  port = Number(process.env.PORT || 8787);
if (
  !["127.0.0.1", "localhost", "::1"].includes(host) &&
  (!process.env.APP_ACCESS_TOKEN ||
    !process.env.APP_CURATOR_TOKEN ||
    process.env.APP_ACCESS_TOKEN === process.env.APP_CURATOR_TOKEN)
)
  throw new Error(
    "Distinct APP_ACCESS_TOKEN and APP_CURATOR_TOKEN are required for non-loopback hosting",
  );
const db = openDb(),
  server = createApp(db).listen(port, host);
const stopPreprintWorker = startPreprintWorker(db);
const stopMetadataWorker = startMetadataWorker(db);
server.once("listening", () =>
  console.log(`NICHD library: http://${host}:${port}/nichd-pub/`),
);
server.once("error", (error) => {
  stopPreprintWorker();
  stopMetadataWorker();
  console.error(`NICHD library could not listen: ${error.code || "UNKNOWN"}`);
  db.close();
  process.exitCode = 1;
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(
    signal,
    () => (
      stopPreprintWorker(),
      stopMetadataWorker(),
      server.close(() => {
        db.close();
        process.exit(0);
      })
    ),
  );
