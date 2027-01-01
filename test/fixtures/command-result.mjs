import { Buffer } from 'node:buffer';

function mask(devices) {
  const bytes = Buffer.alloc(8);
  for (const device of devices) {
    bytes[Math.floor(device / 8)] |= 1 << (device % 8);
  }
  return bytes.toString('base64');
}

export function commandResult(success, failed = [], command = 3, type = 1) {
  return '<methodCall><methodName>selve.GW.command.result</methodName><array>' +
    `<int>${command}</int><int>${type}</int><int>${failed.length ? 0 : 1}</int>` +
    `<base64>${mask(success)}</base64><base64>${mask(failed)}</base64></array></methodCall>`;
}

export function successfulResultFor(xml) {
  const [device, command, type] = Array.from(xml.matchAll(/<int>(\d+)<\/int>/g), match => Number(match[1]));
  return commandResult([device], [], command, type);
}
