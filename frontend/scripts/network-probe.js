const dns = require("node:dns").promises;
const net = require("node:net");

function canConnect(host, port, timeout = 1200) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const finish = (reachable) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function main() {
  const [mongoIp, rabbitIp, recommenderIp] = process.argv.slice(2);
  for (const [host, port, ip] of [
    ["mongodb", 27017, mongoIp],
    ["rabbitmq", 5672, rabbitIp],
    ["recommendation-service", 3100, recommenderIp]
  ]) {
    let resolves = false;
    try {
      await dns.lookup(host);
      resolves = true;
    } catch {}
    console.log(`DNS ${host}: ${resolves ? "REACHABLE" : "BLOCKED"}`);
    const reachableByIp = await canConnect(ip, port);
    console.log(`TCP ${host}:${port} by IP: ${reachableByIp ? "REACHABLE" : "BLOCKED"}`);
  }
  const rabbitManagementReachable = await canConnect(rabbitIp, 15672);
  console.log(`TCP rabbitmq:15672 by IP: ${rabbitManagementReachable ? "REACHABLE" : "BLOCKED"}`);

  try {
    const response = await fetch("http://backend-api:3000/health", { signal: AbortSignal.timeout(2000) });
    console.log(`Gateway: ${response.ok ? "REACHABLE" : `HTTP_${response.status}`}`);
    if (!response.ok) process.exitCode = 1;
  } catch {
    console.log("Gateway: BLOCKED");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
