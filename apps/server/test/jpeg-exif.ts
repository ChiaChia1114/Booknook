/**
 * A small JPEG with an EXIF segment (little-endian TIFF) – DateTimeOriginal, CreateDate (the time it
 * was digitised), their offsets and the file's (OffsetTime) and a GPS position, its altitude above or
 * below sea level (GPSAltitudeRef 1) – as cameras write them, for the payload image tests.
 */
export function jpegWithExif(o: {
  dateTimeOriginal?: string;
  offsetTimeOriginal?: string;
  createDate?: string;
  offsetTime?: string;
  offsetTimeDigitized?: string;
  lat?: number;
  lon?: number;
  alt?: number;
  altRef?: 0 | 1;
}): Buffer {
  type Entry = { tag: number; type: number; count: number; data: Buffer | null; value: number };
  const ascii = (s: string) => Buffer.from(`${s}\0`, 'latin1');
  const rationals = (vals: [number, number][]) => {
    const b = Buffer.alloc(vals.length * 8);
    vals.forEach(([n, d], i) => {
      b.writeUInt32LE(n, i * 8);
      b.writeUInt32LE(d, i * 8 + 4);
    });
    return b;
  };
  const dms = (v: number): [number, number][] => {
    const a = Math.abs(v);
    const d = Math.floor(a);
    const m = Math.floor((a - d) * 60);
    return [[d, 1], [m, 1], [Math.round(((a - d) * 60 - m) * 60 * 1000), 1000]];
  };
  const text = (tag: number, s: string): Entry => ({ tag, type: 2, count: s.length + 1, data: ascii(s), value: 0 });
  const exif: Entry[] = [];
  // In the order of their tags.
  if (o.dateTimeOriginal !== undefined) exif.push(text(0x9003, o.dateTimeOriginal));
  if (o.createDate !== undefined) exif.push(text(0x9004, o.createDate));
  if (o.offsetTime !== undefined) exif.push(text(0x9010, o.offsetTime));
  if (o.offsetTimeOriginal !== undefined) exif.push(text(0x9011, o.offsetTimeOriginal));
  if (o.offsetTimeDigitized !== undefined) exif.push(text(0x9012, o.offsetTimeDigitized));
  const gps: Entry[] = [];
  if (o.lat !== undefined && o.lon !== undefined) {
    gps.push(text(0x0001, o.lat < 0 ? 'S' : 'N'), { tag: 0x0002, type: 5, count: 3, data: rationals(dms(o.lat)), value: 0 });
    gps.push(text(0x0003, o.lon < 0 ? 'W' : 'E'), { tag: 0x0004, type: 5, count: 3, data: rationals(dms(o.lon)), value: 0 });
    if (o.altRef !== undefined) gps.push({ tag: 0x0005, type: 1, count: 1, data: Buffer.from([o.altRef]), value: 0 });
    if (o.alt !== undefined) gps.push({ tag: 0x0006, type: 5, count: 1, data: rationals([[Math.round(Math.abs(o.alt) * 100), 100]]), value: 0 });
  }
  const size = (n: number) => 2 + n * 12 + 4;
  const ifd0: Entry[] = [];
  const exifAt = 8 + size((exif.length ? 1 : 0) + (gps.length ? 1 : 0));
  const gpsAt = exifAt + (exif.length ? size(exif.length) : 0);
  if (exif.length) ifd0.push({ tag: 0x8769, type: 4, count: 1, data: null, value: exifAt });
  if (gps.length) ifd0.push({ tag: 0x8825, type: 4, count: 1, data: null, value: gpsAt });
  let dataAt = gpsAt + (gps.length ? size(gps.length) : 0);
  const data: Buffer[] = [];
  const ifd = (entries: Entry[]) => {
    const b = Buffer.alloc(size(entries.length));
    b.writeUInt16LE(entries.length, 0);
    entries.forEach((e, i) => {
      const at = 2 + i * 12;
      b.writeUInt16LE(e.tag, at);
      b.writeUInt16LE(e.type, at + 2);
      b.writeUInt32LE(e.count, at + 4);
      if (e.data === null) b.writeUInt32LE(e.value, at + 8);
      else if (e.data.length <= 4) e.data.copy(b, at + 8);
      else {
        b.writeUInt32LE(dataAt, at + 8);
        data.push(e.data);
        dataAt += e.data.length;
      }
    });
    return b;
  };
  const blocks = [ifd(ifd0), exif.length ? ifd(exif) : Buffer.alloc(0), gps.length ? ifd(gps) : Buffer.alloc(0)];
  const tiff = Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]), ...blocks, ...data]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), length, body, Buffer.from([0xff, 0xd9])]);
}
