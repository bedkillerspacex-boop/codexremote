import "dotenv/config";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const rl = createInterface({ input, output });

const serverUrl = process.env.SERVER_URL || await rl.question("Server URL: ");
const pairingCode = process.env.PAIRING_CODE || await rl.question("Pairing code: ");
const deviceName = process.env.DEVICE_NAME || await rl.question("Device name: ");

const response = await fetch(new URL("/api/devices/register", serverUrl), {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ pairingCode, deviceName })
});

if (!response.ok) {
  console.error(await response.text());
  process.exit(1);
}

const data = await response.json();
console.log("Device registered.");
console.log(`DEVICE_TOKEN=${data.deviceToken}`);
console.log(`DEVICE_NAME=${data.device.name}`);

rl.close();
