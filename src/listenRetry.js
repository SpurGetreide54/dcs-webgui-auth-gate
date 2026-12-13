// starts a server listening and waits for a bind address that is not up
// yet instead of exiting, runs inside the windows mission agent
// see docs/Why.md#why-does-the-agent-wait-for-its-bind-address-instead-of-exiting

// section: constants

// the pause between two attempts, the same as the service's own restart delay
const LISTEN_RETRY_MS = 5000;
// a repeated "waiting" line goes out every this many attempts, one minute at the default
const LOG_EVERY_ATTEMPTS = 12;

// section: listening

// calls listen and calls it again while the address is not on the host yet
// resolves with the number of attempts once the server listens
// a different listen error goes to onFatal, by default it is thrown
function listenWithRetry({
  server,
  port,
  address,
  retryMs = LISTEN_RETRY_MS,
  log = console.log,
  onFatal = (err) => {
    throw err;
  },
  setTimer = setTimeout,
}) {
  return new Promise((resolve) => {
    let attempts = 0;

    // one try at binding, a failure arrives later as an error event
    function attempt() {
      attempts++;
      server.listen(port, address);
    }

    server.on("listening", () => {
      // case: the address was missing at first, say that it is up now
      if (attempts > 1) log(`${address} is up, listening after ${attempts} attempts.`);
      resolve(attempts);
    });

    server.on("error", (err) => {
      // case: any other error, waiting does not fix it
      if (err.code !== "EADDRNOTAVAIL") return onFatal(err);
      // case: the address is not on the host yet, say so now and then
      if (attempts === 1 || attempts % LOG_EVERY_ATTEMPTS === 0) {
        log(`Waiting for ${address || "the bind address"} to come up, listen failed with EADDRNOTAVAIL (attempt ${attempts}).`);
      }
      setTimer(attempt, retryMs);
    });

    attempt();
  });
}

module.exports = { LISTEN_RETRY_MS, LOG_EVERY_ATTEMPTS, listenWithRetry };
