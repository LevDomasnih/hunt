#!/usr/bin/env node
// Direct tests for the Node KV adapter (crm/node/kv.mjs): put/get for text, JSON,
// ArrayBuffer and a stream, metadata through getWithMetadata, expirationTtl,
// list by prefix with a cursor across pages, and delete. Plain Node + node:sqlite,
// an in-memory database, no server, no network.
// Usage: node scripts/test-node-kv.mjs (from crm/)
import { DatabaseSync } from 'node:sqlite';
import { NodeKV } from '../node/kv.mjs';

let pass = 0, fail = 0;
const ok = (c, name, x = '') => { if (c) pass++; else { fail++; console.log('FAIL', name, x); } };
const eq = (a, b, name) => ok(a === b, name, 'got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b));
const deep = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, 'got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const kv = new NodeKV(new DatabaseSync(':memory:'));

try {
  // Missing keys.
  eq(await kv.get('nope'), null, 'get: missing key is null');
  deep(await kv.getWithMetadata('nope'), { value: null, metadata: null }, 'getWithMetadata: missing key');

  // put/get: text (default type, explicit type, opts object).
  await kv.put('t:text', 'hello');
  eq(await kv.get('t:text'), 'hello', 'get: text (default type)');
  eq(await kv.get('t:text', 'text'), 'hello', 'get: text (explicit type)');
  eq(await kv.get('t:text', { type: 'text' }), 'hello', 'get: text (opts object)');

  // put/get: JSON.
  await kv.put('t:json', JSON.stringify({ a: 1, b: ['x'] }));
  deep(await kv.get('t:json', 'json'), { a: 1, b: ['x'] }, 'get: json');

  // put/get: ArrayBuffer and Uint8Array.
  await kv.put('t:bin', new TextEncoder().encode('binary-data').buffer);
  const back = await kv.get('t:bin', 'arrayBuffer');
  eq(back instanceof ArrayBuffer, true, 'get: arrayBuffer returns an ArrayBuffer');
  eq(new TextDecoder().decode(back), 'binary-data', 'get: arrayBuffer round-trips');
  await kv.put('t:view', new Uint8Array([104, 105]));
  eq(await kv.get('t:view'), 'hi', 'put: Uint8Array value');

  // put/get: a stream.
  await kv.put('t:stream', new Response('streamed').body);
  eq(await kv.get('t:stream', 'text'), 'streamed', 'put: stream value, get as text');
  const stream = await kv.get('t:stream', 'stream');
  eq(typeof stream?.getReader, 'function', 'get: stream returns a ReadableStream');
  eq(await new Response(stream).text(), 'streamed', 'get: stream round-trips');

  // put overwrites.
  await kv.put('t:text', 'hello again');
  eq(await kv.get('t:text'), 'hello again', 'put: overwrite replaces the value');

  // Metadata through getWithMetadata.
  await kv.put('m:one', 'v', { metadata: { tag: 'x', n: 2 } });
  deep((await kv.getWithMetadata('m:one')).metadata, { tag: 'x', n: 2 }, 'getWithMetadata: metadata round-trips');
  eq((await kv.getWithMetadata('m:one')).value, 'v', 'getWithMetadata: value');
  await kv.put('m:none', 'v');
  eq((await kv.getWithMetadata('m:none')).metadata, null, 'getWithMetadata: no metadata is null');

  // expirationTtl: present before expiry, gone after.
  await kv.put('x:soon', 'v', { expirationTtl: 1 });
  eq(await kv.get('x:soon'), 'v', 'expirationTtl: key present before expiry');
  await sleep(1100);
  eq(await kv.get('x:soon'), null, 'expirationTtl: key gone after expiry');

  // list by prefix with a cursor, across more than one page.
  for (const n of [1, 2, 3, 4, 5]) await kv.put('p:' + n, 'v' + n);
  await kv.put('q:1', 'other');
  const page1 = await kv.list({ prefix: 'p:', limit: 2 });
  deep(page1.keys.map((k) => k.name), ['p:1', 'p:2'], 'list: first page by prefix');
  eq(page1.list_complete, false, 'list: first page is not complete');
  eq(page1.cursor, 'p:2', 'list: cursor is the last key of the page');
  const page2 = await kv.list({ prefix: 'p:', limit: 2, cursor: page1.cursor });
  deep(page2.keys.map((k) => k.name), ['p:3', 'p:4'], 'list: second page by cursor');
  eq(page2.list_complete, false, 'list: second page is not complete');
  const page3 = await kv.list({ prefix: 'p:', limit: 2, cursor: page2.cursor });
  deep(page3.keys.map((k) => k.name), ['p:5'], 'list: last page');
  eq(page3.list_complete, true, 'list: last page is complete');
  eq(page3.cursor, undefined, 'list: no cursor when complete');
  ok(!page1.keys.some((k) => k.name.startsWith('q:')), 'list: prefix filters out other keys');

  // list entries carry expiration and metadata.
  await kv.put('e:soon', 'v', { expirationTtl: 3600, metadata: { m: 1 } });
  const exp = await kv.list({ prefix: 'e:' });
  eq(exp.keys.length, 1, 'list: one key under the prefix');
  eq(typeof exp.keys[0].expiration, 'number', 'list: expiration is a number');
  ok(exp.keys[0].expiration > Math.floor(Date.now() / 1000), 'list: expiration is in the future');
  deep(exp.keys[0].metadata, { m: 1 }, 'list: metadata on the key entry');

  // delete.
  await kv.put('d:one', 'v');
  await kv.delete('d:one');
  eq(await kv.get('d:one'), null, 'delete: key is gone');
  await kv.delete('d:missing');
  ok(true, 'delete: missing key does not throw');

  // sweep drops expired rows.
  await kv.put('s:soon', 'v', { expirationTtl: 1 });
  await sleep(1100);
  eq(kv.sweep(), 1, 'sweep: drops one expired row');
  eq(await kv.get('s:soon'), null, 'sweep: expired key is gone');
} catch (err) {
  fail++;
  console.log('FAIL', 'unexpected error', err);
}

console.log('node-kv: ' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
