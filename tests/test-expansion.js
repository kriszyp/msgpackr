import { assert } from 'chai';
import { Packr, Unpackr, addExtension, unpack, unpackMultiple } from '../node-index.js';

const packr = new Packr({ useRecords: false, moreTypes: true });
const packed = value => Buffer.from(packr.pack(value));
const hex = string => Buffer.from(string, 'hex');
const uint32 = number => { let bytes = Buffer.alloc(4); bytes.writeUInt32BE(number); return bytes; };
const array = parts => Buffer.concat([hex('dd'), uint32(parts.length), ...parts]);
const shared = (id, value) => Buffer.concat([hex('d669'), uint32(id), value]);
const reference = id => Buffer.concat([hex('d670'), uint32(id)]);
const repeat = (count, value) => Array(count).fill(value);
const expansionError = /Expansion of repeated references exceeds 67108864 bytes/;

// an array that is small in memory, but whose string form doubles with every level
function sharedNesting(levels = 60) {
	let value = shared(levels, hex('90'));
	for (let i = levels - 1; i >= 0; i--)
		value = shared(i, Buffer.concat([hex('92'), value, reference(i + 1)]));
	return value;
}
// an array of bundled strings, with every bundle reading the same strings after it
function bundles(count, length, strings) {
	const size = 6 + length.length;
	const parts = [];
	for (let i = 0; i < count; i++)
		parts.push(hex('d662'), uint32((count - i) * size - 2), length);
	return Buffer.concat([hex('dd'), uint32(count), ...parts, strings]);
}

suite('expansion limits', function() {
	this.timeout(10000);
	const longString = 'x'.repeat(1000000);

	test('bundles that share one long string are limited', () => {
		const strings = Buffer.concat([packed(longString), hex('a0')]);
		// a negative length is for the first string
		assert.deepEqual(unpack(bundles(2, hex('c1d1fc18'), strings)), repeat(2, 'x'.repeat(1000)));
		assert.throws(() => unpack(bundles(1000, hex('c1d1fc18'), strings)), expansionError);
		assert.strictEqual(unpack(packed(1)), 1, 'still usable');
	});

	test('sets from a referenced array are limited', () => {
		const source = count => array([shared(1, packed(Array.from({ length: 10000 }, (_, i) => i))), ...repeat(count, Buffer.concat([hex('d47300'), reference(1)]))]);
		assert.strictEqual(unpack(source(3))[3].size, 10000);
		assert.throws(() => unpack(source(1000)), expansionError);
	});

	test('aggregated errors share a referenced array', () => {
		const source = array([shared(1, packed(repeat(100000, 1))),
			...repeat(1000, Buffer.concat([hex('d4650094'), packed('AggregateError'), hex('a0c0'), reference(1)]))]);
		const result = unpack(source);
		assert.instanceOf(result[1000], AggregateError);
		assert.strictEqual(result[1000].errors, result[0]);
		assert.deepEqual(unpack(packed(new AggregateError([1, 'b'], 'text'))).errors, [1, 'b']);
	});

	test('nested record definitions with referenced keys are limited', () => {
		const definition = Buffer.concat([hex('d47240'), reference(1)]);
		const source = array([shared(1, packed(repeat(100000, ''))), ...repeat(2000, definition)]);
		assert.throws(() => new Unpackr().unpack(source), expansionError);
	});

	test('a missing bundled string length does not disable the limit', () => {
		const sets = array([shared(1, packed(repeat(100000, 1))), ...repeat(1000, Buffer.concat([hex('d47300'), reference(1)]))]);
		const source = Buffer.concat([hex('92'), hex('d662'), uint32(sets.length + 4 + 1), hex('01'), sets, hex('a0d9')]);
		assert.throws(() => unpack(source), /Unexpected end/);
	});

	test('a set target is only used for a set', () => {
		// an id extension with a length of 0x73, which is the type of a set
		const levels = 100;
		const idWithLength = id => Buffer.concat([hex('c77369'), Buffer.alloc(111), uint32(id)]);
		const values = array([...Array.from({ length: levels }, (_, i) => reference(i)), ...repeat(100, hex('01'))]);
		const source = Buffer.concat([...Array.from({ length: levels }, (_, i) => idWithLength(i)), hex('d47300'), values]);
		const OriginalAdd = Set.prototype.add;
		let added = 0;
		Set.prototype.add = function(value) {
			added++;
			return OriginalAdd.call(this, value);
		};
		try {
			unpack(source);
		} finally {
			Set.prototype.add = OriginalAdd;
		}
		assert.isBelow(added, 1000);
		const cyclic = new Set([1, 2]);
		cyclic.add(cyclic);
		const cloner = new Packr({ structuredClone: true });
		const result = cloner.unpack(cloner.pack(cyclic));
		assert.isTrue(result.has(result) && result.has(2) && result.size === 3);
	});

	test('a bundled string with an invalid token does not add to the limit', () => {
		const count = 14000;
		const sets = repeat(500, Buffer.concat([hex('d47300'), reference(1)]));
		const setsLength = Buffer.concat(sets).length;
		// each has the value 1, and refers to the invalid tokens at the end
		const invalid = Array.from({ length: count }, (_, i) => Buffer.concat([hex('d662'), uint32((count - i) * 7 - 6 + 4 + setsLength), hex('01')]));
		const source = count => Buffer.concat([array([shared(1, packed(repeat(10000, 1))), ...invalid.slice(-count), ...sets]), hex('00010001')]);
		assert.throws(() => unpack(source(count)), expansionError);
	});

	test('a referenced bigint is not converted repeatedly for the preview', () => {
		const large = shared(1, Buffer.concat([hex('c9'), uint32(0x80000), hex('42'), Buffer.alloc(0x80000, 0x55)]));
		const start = Date.now();
		assert.throws(() => unpack(Buffer.concat([array([large, ...repeat(1000, reference(1))]), hex('00')])), /end of buffer not reached \["large bigint"/);
		assert.throws(() => unpack(Buffer.concat([packed([5n, 2n ** 64n - 1n]), hex('00')])), /\["5n","18446744073709551615n"\]/);
		assert.isBelow(Date.now() - start, 3000);
	});

	test('an extension that catches an invalid source does not disable the limit', () => {
		class Catching {}
		addExtension({ Class: Catching, type: 0x33, pack: () => Buffer.alloc(0), read: data => { try { return data.many ? unpackMultiple(data) : unpack(data); } catch { return null; } } });
		const sets = repeat(1000, Buffer.concat([hex('d47300'), reference(1)]));
		for (const invalid of ['a', { byteLength: 'x', many: true }, { byteLength: -1e15, many: true }, { byteLength: -1e15 }])
			assert.throws(() => unpack(array([shared(1, packed(repeat(100000, 1))), hex('d43300'), packed(invalid), ...sets])), expansionError);
	});

	test('a bundle can not move back to repeat values', () => {
		const back = Buffer.concat([hex('a0a0'), hex('d662'), uint32(-4 >>> 0), hex('01')]);
		assert.throws(() => unpackMultiple(Buffer.concat([back, back])), /Unexpected bundle position|Expected string/);
		const self = Buffer.concat([hex('a0a0'), hex('d662'), uint32(-8 + 4 >>> 0), hex('01')]);
		let count = 0;
		assert.throws(() => unpackMultiple(self, () => { if (++count > 10) throw new Error('Repeated'); }), /Unexpected bundle position/);
	});

	test('a cut-off bundled string is incomplete, and is not read past the end', () => {
		const source = Buffer.concat([hex('92'), hex('d662'), uint32(18), hex('c1d041'), hex('d662'), uint32(9), hex('c10000'), hex('a0d941a0a0')]);
		const larger = Buffer.concat([source, Buffer.alloc(80, 120)]);
		for (let end = 1; end < larger.length; end++) {
			let text;
			try {
				text = JSON.stringify(unpack(larger, { start: 0, end }));
			} catch (error) {
				text = error.message;
			}
			if (end <= source.length) assert.notInclude(text, 'xx', 'end ' + end);
		}
		assert.throws(() => unpack(hex('92d66200000010c1ffd66200000006c101a0a100580059'), { end: 20 }), /Unexpected end/);
		// the first string is past the end, and the second bundle is within it
		assert.throws(() => unpack(hex('92d66200000011c103d66200000006c101a0a161a0a3616263'), { end: 20 }), /Unexpected end/);
		const bundler = new Packr({ bundleStrings: true, moreTypes: true });
		const data = [/a (longer) regular expression/, Buffer.alloc(50), 'some text'];
		const complete = Buffer.from(bundler.pack(data));
		assert.deepEqual(bundler.unpack(complete), data);
		for (let end = 1; end < complete.length; end++) {
			try {
				bundler.unpack(complete, { start: 0, end });
				assert.fail('expected an error');
			} catch (error) {
				assert.isTrue(error.incomplete, end + ' ' + error);
			}
		}
	});

	test('nested unpacks copy the source once', () => {
		class Small {}
		addExtension({ Class: Small, type: 0x32, pack: () => Buffer.alloc(0), unpack: data => unpack(data) });
		const source = array([packed(Buffer.alloc(4000000)), ...repeat(20000, hex('d43201'))]);
		const start = Date.now();
		assert.strictEqual(unpack(source)[20000], 1);
		assert.isBelow(Date.now() - start, 3000);
	});

	test('conversions of a referenced value are limited', () => {
		const bigint = shared(1, Buffer.concat([hex('c70c42'), Buffer.alloc(12, 0x55)]));
		assert.strictEqual(unpack(array([bigint, Buffer.concat([hex('81'), reference(1), hex('01')])])).length, 2);
		const large = shared(1, Buffer.concat([hex('c9'), uint32(20000), hex('42'), Buffer.alloc(20000, 0x55)]));
		const error = Buffer.concat([hex('d4650093'), packed('Error'), reference(1), hex('c0')]);
		assert.throws(() => unpack(array([large, ...repeat(3000, error)])), expansionError);
		const regexp = Buffer.concat([hex('d4780092'), reference(1), hex('a0')]);
		assert.throws(() => unpack(array([shared(1, packed(longString)), ...repeat(1000, regexp)])), expansionError);
		const key = Buffer.concat([hex('81'), reference(1), hex('01')]);
		assert.throws(() => unpack(array([large, ...repeat(3000, key)])), expansionError);
	});

	test('nested ids that copy one array are limited', () => {
		const levels = 500;
		const references = Array.from({ length: levels }, (_, i) => reference(i));
		let value = array([...references, ...repeat(20000, hex('01'))]);
		value = Buffer.concat([...Array.from({ length: levels }, (_, i) => Buffer.concat([hex('d669'), uint32(i)])), value]);
		assert.throws(() => unpack(value), expansionError);
	});

	test('arrays of repeated strings as map keys are limited', () => {
		const unpackr = new Unpackr({ allowArraysInMapKeys: true, mapsAsObjects: true });
		assert.deepEqual(unpackr.unpack(packr.pack(new Map([[['a', 1, ['b', true]], 1]]))), { 'a,1,b,true': 1 });
		const source = Buffer.concat([hex('82'), hex('01'), shared(1, packed(longString)), array(repeat(1000, reference(1))), hex('01')]);
		assert.throws(() => unpackr.unpack(source), expansionError);
		const inner = shared(1, packed(repeat(100000, 1)));
		assert.throws(() => unpackr.unpack(Buffer.concat([hex('82'), hex('01'), inner, array(repeat(1000, reference(1))), hex('01')])), expansionError);
	});

	test('a repeated long record key is not compiled', () => {
		const unpackr = new Unpackr();
		const record = Buffer.concat([hex('d4724091'), reference(1), hex('01'), repeat(8, '4001').reduce((all, item) => Buffer.concat([all, hex(item)]), Buffer.alloc(0))]);
		const source = Buffer.concat([array([shared(1, packed('k-'.repeat(450000)))]).subarray(5), ...repeat(20, record)]);
		const message = Buffer.concat([hex('dd'), uint32(1 + 20 * 9), source]);
		const OriginalStringify = JSON.stringify;
		let compiled = 0;
		JSON.stringify = function(value) {
			if (typeof value === 'string' && value.length === 900000) compiled++;
			return OriginalStringify.apply(this, arguments);
		};
		let result;
		try {
			result = unpackr.unpack(message);
		} finally {
			JSON.stringify = OriginalStringify;
		}
		assert.strictEqual(result.length, 181);
		assert.strictEqual(result[180][result[0]], 1);
		assert.isAtMost(compiled, 1);
	});

	test('the preview of extra data does not write references without bound', () => {
		assert.throws(() => unpack(Buffer.concat([sharedNesting(), hex('00')])), /end of buffer not reached \(JSON view not available/);
		assert.throws(() => unpack(Buffer.concat([array([shared(1, packed(longString)), ...repeat(1000, reference(1))]), hex('00')])), /end of buffer not reached \["x{98}$/);
		assert.throws(() => unpack(Buffer.concat([packed({ name: 'value', list: repeat(1000, 1.5) }), hex('00')])), /end of buffer not reached {"name":"value","list":\[1.5/);
	});

	test('unpackMultiple and nested unpacks share one budget', () => {
		class Embedded {}
		addExtension({ Class: Embedded, type: 0x31, pack: () => Buffer.alloc(0), read: data => unpack(data).length });
		const embedded = shared(1, packed(packed('y'.repeat(1000000))));
		const source = count => array([embedded, ...repeat(count, Buffer.concat([hex('d43100'), reference(1)]))]);
		assert.strictEqual(unpack(source(3))[3], 1000000);
		assert.throws(() => unpack(source(100)), expansionError);

		const strings = Buffer.concat([packed(longString), hex('a0')]);
		const value = bundles(40, hex('c1d1fc18'), strings);
		assert.strictEqual(unpack(value).length, 40);
		assert.strictEqual(unpackMultiple(Buffer.concat([value])).length, 1);
		assert.throws(() => unpackMultiple(Buffer.concat([value, value, value])), expansionError);
		// each unpack in a callback has its own budget, and leaves that of the sequence
		let count = 0;
		assert.throws(() => unpackMultiple(Buffer.concat([value, value, value]), () => {
			for (let i = 0; i < 3; i++) count += unpack(value).length;
			assert.throws(() => unpack(source(100)), expansionError);
		}), expansionError);
		assert.strictEqual(count, 120);
	});

	test('an array of empty arrays as a repeated map key is limited', () => {
		const unpackr = new Unpackr({ allowArraysInMapKeys: true, mapsAsObjects: true });
		const count = 20000;
		const entries = repeat(count, Buffer.concat([reference(1), hex('01')]));
		const source = Buffer.concat([hex('92'), shared(1, array(repeat(count, hex('90')))), hex('df'), uint32(count), ...entries]);
		assert.throws(() => unpackr.unpack(source), expansionError);
	});

	test('a callback can detach the buffer of a value after a nested unpack', () => {
		const values = [];
		unpackMultiple(hex('01c4010203'), value => {
			unpack(hex('05'));
			if (typeof value === 'object') structuredClone(value.buffer, { transfer: [value.buffer] });
			values.push(typeof value);
		});
		assert.deepEqual(values, ['number', 'object', 'number']);
	});

	test('int64 and larger map keys without references are never limited', () => {
		const count = 800000;
		const map = new Map(Array.from({ length: count }, (_, i) => [2n ** 62n + BigInt(i), 1]));
		for (let i = 0; i < 1000; i++) map.set(2n ** BigInt(70 + i), 1);
		const object = new Unpackr({ mapsAsObjects: true }).unpack(packr.pack(map));
		assert.strictEqual(Object.keys(object).length, count + 1000);
	});

	test('packed data without references is never limited', () => {
		const number = 200000;
		const values = Array.from({ length: number }, (_, i) => i);
		for (const options of [{ moreTypes: true }, { moreTypes: true, structuredClone: true }, { bundleStrings: true, moreTypes: true }]) {
			const packr = new Packr(options);
			const cyclic = [...values];
			cyclic.push(cyclic);
			const data = {
				strings: values.map(i => i % 2 ? 'some text ' + i : 'élevé ' + i),
				set: new Set(values),
				sets: values.slice(0, 1000).map(i => new Set([i])),
				bigints: values.slice(0, 100).map(i => 1n << BigInt(i * 20 + 70)),
				regexps: values.slice(0, 1000).map(i => new RegExp('a'.repeat(4000) + i))
			};
			assert.deepEqual(packr.unpack(packr.pack(data)), data);
			if (options.structuredClone) {
				const result = packr.unpack(packr.pack(cyclic));
				assert.strictEqual(result[number], result);
			}
		}
	});
});

suite('extensions do not convert arrays or objects', function() {
	this.timeout(10000);
	const nested = sharedNesting();
	const cases = {
		'regexp source': [hex('d4780092'), nested, hex('a0')],
		'regexp flags': [hex('d4780092a161'), nested],
		'regexp content': [hex('d4780001')],
		'set content': [hex('d47300'), packed('abc')],
		'error content': [hex('d4650001')],
		'record keys': [hex('d47240'), packed('a'), hex('01')],
		'map key': [hex('81'), nested, hex('01')],
		'bundled string length': [hex('d662'), uint32(nested.length + 5), hex('c1'), nested, hex('a0a0')]
	};
	for (const label in cases) {
		test(label, () => {
			assert.throws(() => unpack(Buffer.concat(cases[label])), /expected a primitive|must be an array|Invalid property type|Invalid bundled string length/);
		});
	}

	test('error names and messages', () => {
		const error = (name, message) => unpack(Buffer.concat([hex('d4650093'), name, message, hex('c0')]));
		assert.strictEqual(error(packed('TypeError'), nested).message, '[object Object]');
		assert.strictEqual(String(error(nested, packed('text'))), 'Error: text');
		const typeError = error(packed('TypeError'), packed('text'));
		assert.instanceOf(typeError, TypeError);
		assert.strictEqual(typeError.message, 'text');
		assert.strictEqual(error(packed('Custom'), packed(5)).message, '5');
		assert.strictEqual(error(packed('Error'), hex('d40000')).message, '');
	});
});
