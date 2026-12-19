import { describe, expect, it } from 'vitest';
import { extractAdtsFromTs } from '../src/offscreen/ts-demux';

const PMT_PID = 0x1000;
const ID3_PID = 0x0101;
const AAC_PID = 0x0100;

function tsPacket(pid: number, payloadUnitStart: boolean, payload: number[]): Uint8Array {
  const packet = new Uint8Array(188).fill(0xff);
  packet[0] = 0x47;
  packet[1] = (payloadUnitStart ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  packet[2] = pid & 0xff;
  const stuffing = 184 - payload.length;
  if (stuffing === 0) {
    packet[3] = 0x10;
    packet.set(payload, 4);
  } else {
    packet[3] = 0x30;
    packet[4] = stuffing - 1;
    if (stuffing > 1) {
      packet[5] = 0x00;
    }
    packet.set(payload, 4 + stuffing);
  }
  return packet;
}

function psiPacket(pid: number, section: number[]): Uint8Array {
  const packet = new Uint8Array(188).fill(0xff);
  packet.set([0x47, 0x40 | ((pid >> 8) & 0x1f), pid & 0xff, 0x10, 0x00, ...section]);
  return packet;
}

function pat(): Uint8Array {
  const programs = [0x00, 0x00, 0xe0, 0x10, 0x00, 0x01, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff];
  const body = [0x00, 0x01, 0xc1, 0x00, 0x00, ...programs, 0xde, 0xad, 0xbe, 0xef];
  return psiPacket(0, [0x00, 0xb0, body.length, ...body]);
}

function pmt(): Uint8Array {
  const id3 = [0x15, 0xe0 | (ID3_PID >> 8), ID3_PID & 0xff, 0xf0, 0x03, 0x26, 0x0f, 0x49];
  const aac = [0x0f, 0xe0 | (AAC_PID >> 8), AAC_PID & 0xff, 0xf0, 0x00];
  const body = [0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00, 0xf0, 0x00, ...id3, ...aac, 1, 2, 3, 4];
  return psiPacket(PMT_PID, [0x02, 0xb0, body.length, ...body]);
}

function pes(streamId: number, data: number[]): number[] {
  return [0x00, 0x00, 0x01, streamId, 0x00, 0x00, 0x80, 0x80, 0x05, 0x21, 0, 1, 0, 1, ...data];
}

function concat(packets: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(packets.reduce((sum, packet) => sum + packet.length, 0));
  let offset = 0;
  for (const packet of packets) {
    out.set(packet, offset);
    offset += packet.length;
  }
  return out;
}

function bytes(from: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => (from + index) & 0xff);
}

describe('extractAdtsFromTs', () => {
  it('returns the AAC payload in order and ignores other streams, PES headers and stuffing', () => {
    const firstFrameHead = bytes(1, 170);
    const firstFrameTail = bytes(171, 184);
    const secondFrame = bytes(90, 40);
    const segment = concat([
      pat(),
      pmt(),
      tsPacket(ID3_PID, true, pes(0xbd, bytes(200, 20))),
      tsPacket(AAC_PID, true, pes(0xc0, firstFrameHead)),
      tsPacket(AAC_PID, false, firstFrameTail),
      tsPacket(ID3_PID, false, bytes(7, 30)),
      tsPacket(AAC_PID, true, pes(0xc0, secondFrame)),
    ]);

    expect(Array.from(extractAdtsFromTs(segment))).toEqual([
      ...firstFrameHead,
      ...firstFrameTail,
      ...secondFrame,
    ]);
  });

  it('skips audio packets that continue a PES started before the segment', () => {
    const segment = concat([
      pat(),
      pmt(),
      tsPacket(AAC_PID, false, bytes(50, 184)),
      tsPacket(AAC_PID, true, pes(0xc0, [9, 8, 7])),
    ]);

    expect(Array.from(extractAdtsFromTs(segment))).toEqual([9, 8, 7]);
  });

  it('resynchronises on the sync byte and works on a view inside a larger buffer', () => {
    const packets = concat([pat(), pmt(), tsPacket(AAC_PID, true, pes(0xc0, [1, 2, 3, 4]))]);
    const padded = new Uint8Array(packets.length + 5);
    padded.set([0, 1, 2], 0);
    padded.set(packets, 3);

    expect(Array.from(extractAdtsFromTs(padded.subarray(1, padded.length - 2)))).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it('rejects a segment without an AAC stream', () => {
    expect(() => extractAdtsFromTs(concat([pat()]))).toThrow(/no AAC audio stream/);
    expect(() => extractAdtsFromTs(new Uint8Array(10))).toThrow(/no AAC audio stream/);
  });
});
