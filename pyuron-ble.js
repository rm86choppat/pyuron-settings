// Web Bluetooth adapter for the same newline-delimited protocol used over USB.
import { LineIO, PyuronDevice } from "./pyuron-serial.js";

export const SETTINGS_SERVICE = "68d53f2f-2647-4e8a-ab11-6472b6eebad9";
export const SETTINGS_REQUEST = "68d53f30-2647-4e8a-ab11-6472b6eebad9";
export const SETTINGS_REPLY = "68d53f31-2647-4e8a-ab11-6472b6eebad9";

// The ATT minimum MTU is 23 bytes, including the three-byte write header.
const WRITE_CHUNK_SIZE = 20;

export async function openPyuronBluetooth(bluetooth, { onDisconnect, timeoutMs = 4000 } = {}) {
  const peripheral = await bluetooth.requestDevice({
    filters: [{ services: [SETTINGS_SERVICE] }, { namePrefix: "Pyuron" }],
    optionalServices: [SETTINGS_SERVICE],
  });

  let rx, input, io;
  let closed = false;
  function receive(event) {
    const view = event.target.value;
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    input.enqueue(bytes.slice());
  }
  function end() {
    if (closed) return;
    closed = true;
    peripheral.removeEventListener("gattserverdisconnected", disconnected);
    rx?.removeEventListener("characteristicvaluechanged", receive);
    input?.close();
  }
  function disconnected() {
    end();
    onDisconnect?.();
  }
  async function close() {
    end();
    if (peripheral.gatt.connected) peripheral.gatt.disconnect();
    await io?.close();
  }

  peripheral.addEventListener("gattserverdisconnected", disconnected);
  try {
    const server = await peripheral.gatt.connect();
    const service = await server.getPrimaryService(SETTINGS_SERVICE);
    const tx = await service.getCharacteristic(SETTINGS_REQUEST);
    rx = await service.getCharacteristic(SETTINGS_REPLY);
    const readable = new ReadableStream({ start(controller) { input = controller; } });
    const writable = new WritableStream({
      async write(bytes) {
        for (let offset = 0; offset < bytes.length; offset += WRITE_CHUNK_SIZE) {
          if (closed || !server.connected) throw new DOMException("Bluetooth disconnected", "NetworkError");
          await tx.writeValueWithResponse(bytes.subarray(offset, offset + WRITE_CHUNK_SIZE));
        }
      },
    });
    io = new LineIO(readable, writable);
    rx.addEventListener("characteristicvaluechanged", receive);
    await rx.startNotifications();
    const device = new PyuronDevice(io, { timeoutMs });
    await device.connect();
    device.close = close;
    return device;
  } catch (error) {
    await close();
    throw error;
  }
}
