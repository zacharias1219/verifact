import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { packTar, unpackTar } from '../../src/util/tar.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

/** Builds one raw ustar entry (optionally with a custom typeflag/linkname) for hostile-archive tests. */
function rawEntry(name: string, body: Buffer, typeflag = '0', linkname = ''): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(typeflag, 156);
  h.write(linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
  return Buffer.concat([h, body, pad]);
}
const archive = (...entries: Buffer[]) => Buffer.concat([...entries, Buffer.alloc(1024, 0)]);

describe('tar', () => {
  it('round-trips a tree deterministically, including long and non-ASCII paths', () => {
    const src = makeTempDir();
    const deep = join(src, 'a'.repeat(60), 'b'.repeat(60));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'ünïcode-file.txt'), 'deep');
    writeFileSync(join(src, 'top.txt'), 'top');
    mkdirSync(join(src, 'empty'));
    const t1 = packTar(src);
    const t2 = packTar(src);
    expect(t1.equals(t2)).toBe(true);
    const dest = join(makeTempDir(), 'out');
    const entries = unpackTar(t1, dest);
    expect(readFileSync(join(dest, 'top.txt'), 'utf8')).toBe('top');
    expect(readFileSync(join(dest, 'a'.repeat(60), 'b'.repeat(60), 'ünïcode-file.txt'), 'utf8')).toBe('deep');
    expect(existsSync(join(dest, 'empty'))).toBe(true);
    expect(entries.filter((e) => e.type === 'file').map((e) => e.path).sort()).toEqual([
      `${'a'.repeat(60)}/${'b'.repeat(60)}/ünïcode-file.txt`,
      'top.txt',
    ]);
  });

  it('reads a git-style archive with a global pax header', () => {
    const pax = Buffer.from('52 comment=0123456789abcdef0123456789abcdef01234567\n');
    const buf = archive(rawEntry('pax_global_header', pax, 'g'), rawEntry('dir/', Buffer.alloc(0), '5'), rawEntry('dir/f.txt', Buffer.from('x')));
    const dest = join(makeTempDir(), 'out');
    expect(unpackTar(buf, dest).map((e) => e.path)).toEqual(['dir', 'dir/f.txt']);
  });

  it.each([
    ['symlink', rawEntry('link', Buffer.alloc(0), '2', '/etc/passwd')],
    ['hard link', rawEntry('hl', Buffer.alloc(0), '1', 'top.txt')],
    ['char device', rawEntry('dev', Buffer.alloc(0), '3')],
    ['fifo', rawEntry('fifo', Buffer.alloc(0), '6')],
  ])('refuses a %s entry', (_n, entry) => {
    expect(() => unpackTar(archive(entry), join(makeTempDir(), 'out'))).toThrow(/unsupported tar entry/i);
  });

  it.each(['../escape.txt', '/abs.txt', 'a/../../b.txt', 'a\\b.txt', 'C:x.txt', 'dir/con.txt', 'aux', 'trail. ', 'q?.txt', 'nul.txt'])(
    'refuses unsafe entry path %j and writes nothing',
    (name) => {
      const dest = join(makeTempDir(), 'out');
      expect(() => unpackTar(archive(rawEntry(name, Buffer.from('x'))), dest)).toThrow(/unsafe tar path/i);
      expect(existsSync(dest)).toBe(false);
    },
  );

  it('refuses entries that collide case-insensitively', () => {
    expect(() => unpackTar(archive(rawEntry('A.txt', Buffer.from('1')), rawEntry('a.txt', Buffer.from('2'))), join(makeTempDir(), 'out'))).toThrow(/collide/i);
  });

  it('refuses a corrupted header checksum and a truncated archive', () => {
    const good = rawEntry('f.txt', Buffer.from('hello'));
    const bad = Buffer.from(good);
    bad[0] = bad[0]! ^ 1;
    expect(() => unpackTar(archive(bad), join(makeTempDir(), 'o1'))).toThrow(/checksum/i);
    expect(() => unpackTar(good.subarray(0, 600), join(makeTempDir(), 'o2'))).toThrow(/truncated/i);
  });

  it('refuses to unpack over an existing destination', () => {
    const dest = makeTempDir();
    expect(() => unpackTar(archive(rawEntry('f.txt', Buffer.from('x'))), dest)).toThrow(/already exists/i);
  });

  it('refuses to pack a tree that contains a symlink or junction', async () => {
    const { symlinkSync } = await import('node:fs');
    const src = makeTempDir();
    symlinkSync(makeTempDir('vf-outside-'), join(src, 'l'), 'junction');
    expect(() => packTar(src)).toThrow(/symlink/i);
  });
});
