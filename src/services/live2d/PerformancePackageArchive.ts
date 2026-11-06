/** Streaming, standard ZIP transport. Keep memory bounded to one resource file. */
export async function writePerformancePackageArchive(
  files: readonly { readonly name: string; readonly read: () => Promise<Uint8Array> }[],
  write: (bytes: Uint8Array) => Promise<void>,
): Promise<void> {
  if (files.length > 65535) throw new Error('Performance archive exceeds the ZIP entry limit');
  const central: Uint8Array[] = [];
  let position = 0;
  const emit = async (bytes: Uint8Array) => {
    if (position + bytes.length > 2 * 1024 ** 3) throw new Error('Performance archive exceeds the 2 GB import limit');
    await write(bytes); position += bytes.length;
  };
  for (const file of files) {
    const name = new TextEncoder().encode(file.name);
    if (name.length > 65535) throw new Error('Archive filename is too long');
    const bytes = await file.read(), crc = crc32(bytes), offset = position;
    const header = new Uint8Array(30 + name.length), view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true); view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true); view.setUint16(12, 0x21, true);
    view.setUint32(14, crc, true); view.setUint32(18, bytes.length, true); view.setUint32(22, bytes.length, true);
    view.setUint16(26, name.length, true); header.set(name, 30);
    await emit(header); await emit(bytes);
    const record = new Uint8Array(46 + name.length), index = new DataView(record.buffer);
    index.setUint32(0, 0x02014b50, true); index.setUint16(4, 20, true); index.setUint16(6, 20, true);
    index.setUint16(8, 0x0800, true); index.setUint16(14, 0x21, true); index.setUint32(16, crc, true);
    index.setUint32(20, bytes.length, true); index.setUint32(24, bytes.length, true); index.setUint16(28, name.length, true);
    index.setUint32(42, offset, true); record.set(name, 46); central.push(record);
  }
  const start = position;
  for (const record of central) await emit(record);
  const end = new Uint8Array(22), view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true); view.setUint16(8, files.length, true); view.setUint16(10, files.length, true);
  view.setUint32(12, position - start, true); view.setUint32(16, start, true);
  await emit(end);
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}
