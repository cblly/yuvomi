/**
 * Test: reading a bank export (#1000), public/utils/bank-csv.ts
 * Run: node --test test/test-bank-csv.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeBytes, detectDelimiter, readTable, parseAmount, parseDate, guessDateFormat, guessDecimal,
  guessMapping, mapRows, missingChoices, mappingFile, readMappingFile, EXPORT_HEADER,
} from '../public/utils/bank-csv.ts';

const none = () => null;
const read = (/** @type {string} */ text, patch = {}) => {
  const table = readTable(text);
  return mapRows(table, { ...guessMapping(table), ...patch }, none);
};

test('UTF-8 with and without BOM, and Windows-1252', () => {
  assert.equal(decodeBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x4d, 0xc3, 0xbc])), 'Mü');
  assert.equal(decodeBytes(new Uint8Array([0x4d, 0xfc, 0x6c, 0x6c, 0x20, 0x80])), 'Müll €');
});

test('separators ; , and tab are told apart, decimal commas included', () => {
  assert.equal(detectDelimiter('a;b;c\n1,50;x, y;2\n3,00;z;4\n'), ';');
  assert.equal(detectDelimiter('a,b,c\n1.50,x; y,2\n'), ',');
  assert.equal(detectDelimiter('a\tb\n1,5\tx\n'), '\t');
});

test('lines above the header are passed over, and line numbers are those of the file', () => {
  const table = readTable('Account;DE00\n\nDate;Text;Amount\n01.02.2026;a;-1,00\n');
  assert.deepEqual(table.header, ['Date', 'Text', 'Amount']);
  assert.equal(table.records[0].line, 4);
});

test('a quoted field keeps separators, doubled quotes and line breaks', () => {
  const table = readTable('Date;Text;Amount\n2026-01-02;"Rent; flat\nsecond ""floor""";-1,00\n2026-01-03;b;2,00\n');
  assert.equal(table.records[0].cells[1], 'Rent; flat\nsecond "floor"');
  assert.equal(table.records[1].line, 4);
  const { rows } = mapRows(table, guessMapping(table), none);
  assert.equal(rows[0].title, 'Rent; flat second "floor"');
});

test('one broken line costs that line only: a stray comma, a quote that never closes', () => {
  const stray = read('Date,Text,Amount\n2026-01-01,a,1.00\n2026-01-02,b, c,2.00\n2026-01-03,d,3.00\n', { title: 1, amount: 2, decimal: '.', identity: [1] });
  assert.deepEqual(stray.rows.map((r) => r.title), ['a', 'd']);
  assert.deepEqual(stray.failed.map((f) => [f.line, f.reason]), [[3, 'columns']]);
  const open = read('Date;Text;Amount\n2026-01-01;"a;1,00\n2026-01-02;b;2,00\n2026-01-03;c;3,00\n', { title: 1, amount: 2, decimal: ',', identity: [1] });
  assert.deepEqual(open.rows.map((r) => r.title), ['"a', 'b', 'c']);
  // A later quote inside a text does not close it either.
  const later = read('Date;Text;Amount\n2026-01-01;"a;1,00\n2026-01-02;say "hi" now;2,00\n', { title: 1, amount: 2, decimal: ',', identity: [1] });
  assert.deepEqual(later.rows.map((r) => r.title), ['"a', 'say "hi" now']);
});

test('amounts in integer cents, with thousands separators and every way of signing', () => {
  for (const [raw, decimal, cents] of /** @type {[string, any, number][]} */ ([
    ['1.234,56', ',', 123456], ['1,234.56', '.', 123456], ['1 234,5', ',', 123450], ["1'234.05", '.', 123405],
    ['-12,30', ',', -1230], ['12,30-', ',', -1230], ['(12.30)', '.', -1230], ['−4,00', ',', -400],
    ['+0,07', ',', 7], ['€ -5,00', ',', -500], ['-$5.00', '.', -500], ['5,00 EUR', ',', 500], ['1.000', ',', 100000],
    ['4,1000', ',', 410],
  ])) assert.equal(parseAmount(raw, decimal), cents, `${raw} with ${decimal}`);
  for (const [raw, decimal] of /** @type {[string, any][]} */ ([['12.50', ','], ['1.23,4', ','], ['abc', ','], ['', ','], ['1-2', '.'], ['1,234', ',']])) {
    assert.equal(parseAmount(raw, decimal), null, `${raw} with ${decimal}`);
  }
});

test('the decimal separator is taken from the values or asked', () => {
  assert.equal(guessDecimal(['1.234,56', '2,00']), ',');
  assert.equal(guessDecimal(['1,234.56']), '.');
  assert.equal(guessDecimal(['1.234.567']), ',');
  assert.equal(guessDecimal(['12', '7']), '.');
  assert.equal(guessDecimal(['1.234']), null);
  assert.equal(guessDecimal(['1,50', '1.50']), null);
});

test('day-first and ISO dates; an ambiguous format is not guessed', () => {
  assert.equal(parseDate('03.04.2026', 'dmy'), '2026-04-03');
  assert.equal(parseDate('03/04/26', 'mdy'), '2026-03-04');
  assert.equal(parseDate('2026-04-03 12:00', 'iso'), '2026-04-03');
  assert.equal(parseDate('31.02.2026', 'dmy'), null);
  assert.equal(guessDateFormat(['13.01.2026', '02.01.2026']), 'dmy');
  assert.equal(guessDateFormat(['01/13/2026']), 'mdy');
  assert.equal(guessDateFormat(['2026-01-02']), 'iso');
  assert.equal(guessDateFormat(['03.04.2026', '05.06.2026']), null);
  const table = readTable('Date;Text;Amount\n03.04.2026;shop;-1,00\n');
  assert.deepEqual(missingChoices(guessMapping(table)), ['dateFormat']);
});

test('debit and credit columns', () => {
  const table = readTable('Date;Text;Out;In\n2026-01-01;a;5,00;\n2026-01-02;b;;7,50\n2026-01-03;c;-2,00;0,00\n2026-01-04;d;;\n2026-01-05;e;1,00;1,00\n');
  const mapping = /** @type {any} */ ({ ...guessMapping(table), amount: null, debit: 2, credit: 3, title: 1, decimal: ',', identity: [0, 1] });
  const { rows, failed } = mapRows(table, mapping, none);
  assert.deepEqual(rows.map((r) => r.amount), [-5, 7.5, -2]);
  assert.deepEqual(failed.map((f) => f.reason), ['amount', 'amount']);
});

test('columns are guessed from the values; two money columns are asked for', () => {
  const one = guessMapping(readTable('A;B;C\n13.01.2026;Supermarket Example;-12,00\n'));
  assert.deepEqual([one.date, one.title, one.amount, one.dateFormat, one.decimal], [0, 1, 2, 'dmy', ',']);
  const two = guessMapping(readTable('A;B;C;D\n13.01.2026;Supermarket;-12,00;100,00\n'));
  assert.equal(two.amount, null);
});

test('the own export needs no choice, and its formula guard comes off', () => {
  const table = readTable(`﻿${EXPORT_HEADER.join(',')}\n2026-01-05,"'=1+1 bakery",-3.50,food,,No,Expected,"A"\n2026-01-06,"Private entry",-1.00,Private,,No,Booked,"B"\n`);
  const mapping = guessMapping(table);
  assert.deepEqual(missingChoices(mapping), []);
  const { rows, failed } = mapRows(table, mapping, (v) => (v === 'food' ? 'food' : null));
  assert.equal(rows[0].title, '=1+1 bakery');
  assert.equal(rows[0].pending, true);
  assert.deepEqual(failed.map((f) => f.reason), ['category']);
});

test('the fingerprint does not depend on how the same value is written', () => {
  const a = read('Date;Text;Amount\n13.01.2026;shop;-1.000,00\n');
  const b = read('Date;Text;Amount\n13/01/26;shop;"-1000,00"\n');
  assert.equal(a.rows[0].key, b.rows[0].key);
});

test('a saved mapping file applies to its own header only', () => {
  const table = readTable('Date;Text;Amount\n03.04.2026;shop;-1,00\n');
  const mapping = /** @type {any} */ ({ ...guessMapping(table), dateFormat: 'dmy' });
  const file = mappingFile(table.header, mapping);
  assert.deepEqual(readMappingFile(file, table.header), mapping);
  assert.equal(readMappingFile(file, ['Other', 'Text', 'Amount']), 'other-format');
  assert.equal(readMappingFile('{', table.header), 'invalid');
});
