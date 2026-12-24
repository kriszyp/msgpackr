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

	test('aggregated errors from a referenced array are limited', () => {
		const source = count => array([shared(1, packed(repeat(100000, 1))),
			...repeat(count, Buffer.concat([hex('d4650094'), packed('AggregateError'), hex('a0c0'), reference(1)]))]);
		assert.strictEqual(unpack(source(2))[2].errors.length, 100000);
		assert.throws(() => unpack(source(1000)), expansionError);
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
		assert.throws(() => unpack(Buffer.concat([array([shared(1, packed(longString)), ...repeat(1000, reference(1))]), hex('00')])), /end of buffer not reached \(JSON view not available/);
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
		// a callback has its own budget
		let count = 0;
		unpackMultiple(packed(1), () => {
			for (let i = 0; i < 4; i++) count += unpack(value).length;
		});
		assert.strictEqual(count, 160);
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
				regexps: values.slice(0, 100).map(i => new RegExp('a'.repeat(1000) + i))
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
		'aggregated errors': [hex('d4650094'), packed('AggregateError'), hex('a0c0'), packed('abc')],
		'record keys': [hex('d47240'), packed('a'), hex('01')],
		'map key': [hex('81'), nested, hex('01')],
		'bundled string length': [hex('d662'), uint32(nested.length + 5 - 4), hex('c1'), nested, hex('a0a0')]
	};
	for (const label in cases) {
		test(label, () => {
			assert.throws(() => unpack(Buffer.concat(cases[label])), /expected a primitive|must be an array|Invalid property type|Invalid bundled string length/);
		});
	}

	test('error names and messages', () => {
		const error = (name, message) => unpack(Buffer.concat([hex('d4650093'), name, message, hex('c0')]));
		assert.strictEqual(error(packed('TypeError'), nested).message, '[object Object]');
		assert.isArray(error(nested, packed('text')).name);
		const typeError = error(packed('TypeError'), packed('text'));
		assert.instanceOf(typeError, TypeError);
		assert.strictEqual(typeError.message, 'text');
		assert.strictEqual(error(packed('Custom'), packed(5)).message, '5');
		assert.strictEqual(error(packed('Error'), hex('d40000')).message, '');
	});
});
