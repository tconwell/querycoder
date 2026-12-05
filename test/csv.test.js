import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, stringifyCsv } from '../src/core/csv.js';

test('parses simple rows and drops blank lines', () => {
  assert.deepEqual(parseCsv('a,b,c\n1,2,3\n\n4,,6\n'), [
    ['a', 'b', 'c'],
    ['1', '2', '3'],
    ['4', '', '6'],
  ]);
});

test('handles quotes, escaped quotes, commas and embedded newlines', () => {
  const text = 'name,sql\r\n"x, y","CONCAT(\'""\', t.a)"\r\nz,"LEFT JOIN t\r\n\tON a = b"\r\n';
  assert.deepEqual(parseCsv(text), [
    ['name', 'sql'],
    ['x, y', 'CONCAT(\'"\', t.a)'],
    ['z', 'LEFT JOIN t\r\n\tON a = b'],
  ]);
});

test('strips a BOM and accepts CR-only line endings', () => {
  assert.deepEqual(parseCsv('﻿a,b\r1,2'), [
    ['a', 'b'],
    ['1', '2'],
  ]);
});

test('keeps a trailing empty field', () => {
  assert.deepEqual(parseCsv('a,b\n1,\n'), [
    ['a', 'b'],
    ['1', ''],
  ]);
});

test('throws on an unterminated quote', () => {
  assert.throws(() => parseCsv('a\n"oops'), /unterminated/);
});

test('stringify round-trips', () => {
  const rows = [
    ['a', 'b,c', 'say "hi"'],
    ['multi\nline', ' padded ', ''],
  ];
  assert.deepEqual(parseCsv(stringifyCsv(rows)), rows);
});
