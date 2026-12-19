const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const PAT_PID = 0;
const STREAM_TYPE_AAC_ADTS = 0x0f;

/**
 * Extracts the AAC ADTS elementary stream of an MPEG-TS segment, as Twitch serves its
 * Audio_Only rendition. Browsers decode ADTS but not the TS container around it.
 */
export function extractAdtsFromTs(segment: Uint8Array): Uint8Array {
  const view = new DataView(segment.buffer, segment.byteOffset, segment.byteLength);
  const parts: Uint8Array[] = [];
  let totalLength = 0;
  let pmtPid = -1;
  let audioPid = -1;
  let insidePes = false;

  let offset = 0;
  while (offset + TS_PACKET_SIZE <= segment.length) {
    if (view.getUint8(offset) !== TS_SYNC_BYTE) {
      offset += 1;
      continue;
    }
    const end = offset + TS_PACKET_SIZE;
    const flags = view.getUint8(offset + 1);
    const payloadUnitStart = (flags & 0x40) !== 0;
    const pid = ((flags & 0x1f) << 8) | view.getUint8(offset + 2);
    const adaptationControl = (view.getUint8(offset + 3) >> 4) & 0x3;
    let payload = offset + 4;
    if ((adaptationControl & 0x2) !== 0) {
      payload += 1 + view.getUint8(payload);
    }
    if ((adaptationControl & 0x1) !== 0 && payload < end) {
      if (pid === PAT_PID && payloadUnitStart && pmtPid < 0) {
        pmtPid = readProgramMapPid(view, payload, end);
      } else if (pid === pmtPid && payloadUnitStart && audioPid < 0) {
        audioPid = readAacPid(view, payload, end);
      } else if (pid === audioPid) {
        let start = payload;
        if (payloadUnitStart) {
          start = readPesPayloadStart(view, payload, end);
          insidePes = start >= 0;
        }
        if (insidePes && start < end) {
          const part = segment.subarray(start, end);
          parts.push(part);
          totalLength += part.length;
        }
      }
    }
    offset = end;
  }

  if (audioPid < 0) {
    throw new Error('MPEG-TS segment carries no AAC audio stream');
  }
  const adts = new Uint8Array(totalLength);
  let written = 0;
  for (const part of parts) {
    adts.set(part, written);
    written += part.length;
  }
  return adts;
}

function sectionBounds(view: DataView, payload: number, end: number, tableId: number) {
  const start = payload + 1 + view.getUint8(payload);
  if (start + 3 > end || view.getUint8(start) !== tableId) {
    return null;
  }
  const sectionLength = ((view.getUint8(start + 1) & 0x0f) << 8) | view.getUint8(start + 2);
  // The last four bytes of a section are its CRC.
  return { start, dataEnd: Math.min(start + 3 + sectionLength - 4, end) };
}

function readProgramMapPid(view: DataView, payload: number, end: number): number {
  const section = sectionBounds(view, payload, end, 0x00);
  if (section === null) {
    return -1;
  }
  for (let entry = section.start + 8; entry + 4 <= section.dataEnd; entry += 4) {
    if (view.getUint16(entry) !== 0) {
      return ((view.getUint8(entry + 2) & 0x1f) << 8) | view.getUint8(entry + 3);
    }
  }
  return -1;
}

function readAacPid(view: DataView, payload: number, end: number): number {
  const section = sectionBounds(view, payload, end, 0x02);
  if (section === null || section.start + 12 > section.dataEnd) {
    return -1;
  }
  const programInfoLength =
    ((view.getUint8(section.start + 10) & 0x0f) << 8) | view.getUint8(section.start + 11);
  let entry = section.start + 12 + programInfoLength;
  while (entry + 5 <= section.dataEnd) {
    const pid = ((view.getUint8(entry + 1) & 0x1f) << 8) | view.getUint8(entry + 2);
    if (view.getUint8(entry) === STREAM_TYPE_AAC_ADTS) {
      return pid;
    }
    entry += 5 + (((view.getUint8(entry + 3) & 0x0f) << 8) | view.getUint8(entry + 4));
  }
  return -1;
}

function readPesPayloadStart(view: DataView, payload: number, end: number): number {
  if (
    payload + 9 > end ||
    view.getUint8(payload) !== 0x00 ||
    view.getUint8(payload + 1) !== 0x00 ||
    view.getUint8(payload + 2) !== 0x01
  ) {
    return -1;
  }
  const start = payload + 9 + view.getUint8(payload + 8);
  return start <= end ? start : -1;
}
