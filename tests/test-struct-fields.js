import { Packr, Unpackr, UnpackrStream, decodeIter } from '../node-index.js';
import { createStructon } from 'structon';
import { assert } from 'chai';

const StructPackr = createStructon(Packr);

function createStore(options) {
	let saved;
	// a new object each time, as the constructor keeps the instance's structures in its options
	const storeOptions = () => ({
		maxSharedStructures: 32,
		maxOwnStructures: 256,
		getStructures() {
			return saved && new Unpackr({ useRecords: false }).unpack(saved);
		},
		saveStructures(structures) {
			saved = Buffer.from(new Packr({ useRecords: false }).pack(structures));
		},
		...options
	});
	const writer = new StructPackr(storeOptions());
	return {
		writer,
		pack: value => Buffer.from(writer.pack(value)),
		freshReader: () => new StructPackr(storeOptions()),
		useSharedShapes(count) {
			for (let i = 0; i < count; i++) writer.pack([{ ['shared' + i]: i }]);
			assert.equal(writer.structures.sharedLength, count);
		}
	};
}

const newShapes = (count, prefix = 'first') => Array.from({ length: count }, (_, i) => ({ [prefix + i]: i }));
const nestedShapes = count => Array.from({ length: count }, (_, i) => ({ ['outer' + i]: { ['inner' + i]: { same: i } } }));
const sameShapeTwice = key => [{ [key]: 1 }, { [key]: 2 }];

suite('record ids in struct fields', function () {
	this.timeout(20000);

	for (const [label, shapes] of [['new shapes', newShapes], ['new shapes nested in new shapes', nestedShapes]]) {
		test(`0 to 80 ${label} in the first field`, () => {
			for (let count = 0; count <= 80; count++) {
				const store = createStore();
				store.useSharedShapes(32);
				const record = { id: count, first: shapes(count), second: sameShapeTwice('b'), third: newShapes(3, 'c'), last: sameShapeTwice('d') };
				const bytes = store.pack(record);
				assert.deepEqual(store.freshReader().unpack(bytes), record, `${count} shapes`);
				assert.deepEqual(store.freshReader().unpack(bytes, { lazy: true }).last, record.last, `${count} shapes, only the last field`);
				const alone = store.pack(record.last);
				assert.deepEqual(bytes.subarray(-alone.length), alone, `${count} shapes, bytes of the last field`);
			}
		});
	}

	test('shapes that a field adds to the shared structures keep their ids', () => {
		const store = createStore();
		store.useSharedShapes(20);
		const first = newShapes(60);
		const records = [
			{ first, second: [...first, ...sameShapeTwice('b')], last: sameShapeTwice('d') },
			{ first: newShapes(40, 'other'), second: first, last: [{ shared3: 1 }, ...sameShapeTwice('d')] }
		];
		const encoded = records.map(store.pack);
		assert.equal(store.writer.structures.sharedLength, 32);
		encoded.forEach((bytes, i) => assert.deepEqual(store.freshReader().unpack(bytes), records[i]));
	});

	test('shared and other shapes while the shared structures fill up', () => {
		const store = createStore({ maxSharedStructures: 1, shouldShareStructure: keys => keys[0] === 'shared' });
		const record = { first: [{ a: 1 }, { b: 2 }], last: [{ a: 1 }, { shared: 2 }, { b: 3 }, { c: 4 }, { a: 5 }, { shared: 6 }] };
		const bytes = store.pack(record);
		assert.deepEqual(store.freshReader().unpack(bytes), record);
	});

	test('a record that structon encodes twice', () => {
		const store = createStore();
		store.useSharedShapes(32);
		store.pack({ first: [], last: [] }); // sizes the fixed section of the next record
		const { _writeStruct } = store.writer;
		let packedFields = 0;
		store.writer._writeStruct = function (...args) {
			const pack = args[6];
			args[6] = (value, position, notify) => {
				if (!notify) packedFields++;
				return pack(value, position, notify);
			};
			return _writeStruct.apply(this, args);
		};
		const record = { first: newShapes(20), last: sameShapeTwice('d') };
		for (let i = 0; i < 40; i++) record['number' + i] = i * 1000 + 1000;
		const bytes = store.pack(record);
		assert.equal(packedFields, 4);
		assert.deepEqual(store.freshReader().unpack(bytes), record);
	});

	test('sequential packing', () => {
		const store = createStore({ sequential: true });
		store.useSharedShapes(32);
		const list = [...sameShapeTwice('a'), { b: 3 }];
		const record = { first: list, second: [...list, ...newShapes(40)], last: [{ b: 4 }, { first39: 5 }] };
		const encoded = [list, list, record, list, record].map(store.pack);
		assert.isBelow(encoded[1].length, encoded[0].length); // uses the definitions in the value before it
		for (const bytes of [encoded[2], encoded[4]]) {
			assert.deepEqual(store.freshReader().unpack(bytes), record);
			assert.deepEqual(store.freshReader().unpack(bytes, { lazy: true }).last, record.last);
		}
		const reader = store.freshReader();
		assert.deepEqual(reader.unpackMultiple(Buffer.concat(encoded.slice(0, 2))), [list, list]);
		assert.deepEqual(reader.unpack(encoded[2]), record);
		assert.deepEqual(reader.unpackMultiple(encoded[3]), [list]);
	});

	for (const maxSharedStructures of [32, 1024]) {
		test(`shapes that are not shared, maxSharedStructures ${maxSharedStructures}`, () => {
			const store = createStore({ maxSharedStructures, shouldShareStructure: () => false });
			for (const count of [40, 3, 80]) {
				const record = { first: newShapes(count), second: sameShapeTwice('b'), last: sameShapeTwice('d') };
				assert.deepEqual(store.freshReader().unpack(store.pack(record)), record);
			}
		});
	}

	test('records written by 2.1.6', () => {
		const structures = Buffer.from('gqVuYW1lZNwAIJGiczCRonMxkaJzMpGiczORonM0kaJzNZGiczaRonM3kaJzOJGiczmRo3MxMJGjczExkaNzMTKRo3MxM5GjczE0' +
			'kaNzMTWRo3MxNpGjczE3kaNzMTiRo3MxOZGjczIwkaNzMjGRo3MyMpGjczIzkaNzMjSRo3MyNZGjczI2kaNzMjeRo3MyOJGjczI5kaNzMzCRo3MzMaV0eXBlZJKSkwEC' +
			'pWZpcnN0lAECpnNlY29uZP6ekwAEom4wkwAEom4xkwAEom4ykwAEom4zkwAEom40kwAEom41kwAEom42kwAEom43kwAEom44kwAEom45kwAEo24xMJMABKNuMTGTAQKl' +
			'Zmlyc3SUAQKmc2Vjb25k/g==', 'base64');
		const written = Buffer.from('IAAAOQHcACDVcmAAkaJhMADVcmEAkaJhMQHVcmIAkaJhMgLVcmMAkaJhMwPVcmQAkaJhNATVcmUAkaJhNQXVcmYAkaJhNgbVcmcA' +
			'kaJhNwfVcmgAkaJhOAjVcmkAkaJhOQnVcmoAkaNhMTAK1XJrAJGjYTExC9VybACRo2ExMgzVcm0AkaNhMTMN1XJuAJGjYTE0DtVybwCRo2ExNQ/VcnAAkaNhMTYQ1XJx' +
			'AJGjYTE3EdVycgCRo2ExOBLVcnMAkaNhMTkT1XJ0AJGjYTIwFNVydQCRo2EyMRXVcnYAkaNhMjIW1XJ3AJGjYTIzF9VyeACRo2EyNBjVcnkAkaNhMjUZ1XJ6AJGjYTI2' +
			'GtVyewCRo2EyNxvVcnwAkaNhMjgc1XJ9AJGjYTI5HdVyfgCRo2EzMB7Vcn8AkaNhMzEfktVyYAGRoWIBYAEC', 'base64');
		const writtenTwice = Buffer.from('IegDAADQBwAAuAsAAKAPAACIEwAAcBcAAFgbAABAHwAAKCMAABAnAAD4KgAA4C4AAAAAmQDcABDVcnEAkaJjMADVcnIAkaJj' +
			'MQHVcnMAkaJjMgLVcnQAkaJjMwPVcnUAkaJjNATVcnYAkaJjNQXVcncAkaJjNgbVcngAkaJjNwfVcnkAkaJjOAjVcnoAkaJjOQnVcnsAkaNjMTAK1XJ8AJGjYzExC9Vy' +
			'fQCRo2MxMgzVcn4AkaNjMTMN1XJ/AJGjYzE0DtVyYAGRo2MxNQ+S1XJhAZGhZAFhAQI=', 'base64');
		const freshReader = () => new StructPackr({ getStructures: () => new Unpackr({ useRecords: false }).unpack(structures) });
		assert.deepEqual(freshReader().unpack(written), { first: newShapes(32, 'a'), second: sameShapeTwice('b') });
		const numbers = {};
		for (let i = 0; i < 12; i++) numbers['n' + i] = i * 1000 + 1000;
		assert.deepEqual(freshReader().unpack(writtenTwice), { ...numbers, first: newShapes(16, 'c'), second: sameShapeTwice('d') });
		assert.deepEqual(freshReader().unpack(written, { lazy: true }).second, sameShapeTwice('b'));
	});
});

suite('two-byte record ids with nothing in the slot of their first byte', function () {
	this.timeout(20000);
	const notShared = { structures: [], maxSharedStructures: 1024, maxOwnStructures: 256, shouldShareStructure: () => false };
	const value = [...newShapes(40), { list: [...newShapes(40), 5, 100, 'text'], more: sameShapeTwice('b') }];
	const twoByteDefinition = [0xd5, 0x72, 0x60, 1, 0x91, 0xa1, 0x61, 7]; // { a: 7 } as id 0x60, 1

	test('ids start over in each pack when shapes are not shared', () => {
		const packr = new Packr({ ...notShared, structures: [], maxSharedStructures: 32 });
		const alone = Buffer.from(packr.pack(sameShapeTwice('b')));
		packr.pack(newShapes(40));
		assert.deepEqual(Buffer.from(packr.pack(sameShapeTwice('b'))), alone);
	});

	test('unpack, and a truncated encoding is incomplete', () => {
		const encoded = Buffer.from(new Packr({ ...notShared, structures: [] }).pack(value));
		for (const options of [{}, { structures: [] }, { getStructures: () => [] }]) {
			assert.deepEqual(new Unpackr(options).unpack(encoded), value);
		}
		const unpackr = new Unpackr();
		for (let end = 0; end < encoded.length; end++) {
			for (const args of [[Buffer.from(encoded.subarray(0, end))], [encoded, end]]) {
				let error;
				try {
					unpackr.unpack(...args);
				} catch (caught) {
					error = caught;
				}
				assert.isTrue(error && error.incomplete, `[0, ${end})`);
			}
		}
	});

	test('streams split at any point', async () => {
		const packr = new Packr({ ...notShared, structures: [], sequential: true });
		const values = [value, sameShapeTwice('b'), value, { list: newShapes(3) }];
		const encoded = Buffer.concat(values.map(value => Buffer.from(packr.pack(value))));
		for (let split = 1; split < encoded.length; split++) {
			assert.deepEqual([...decodeIter([encoded.subarray(0, split), encoded.subarray(split)])], values, `split at ${split}`);
		}
		for (const size of [1, 2, 7]) {
			const stream = new UnpackrStream();
			const received = [];
			stream.on('data', value => received.push(value));
			await new Promise((resolve, reject) => {
				stream.on('error', reject);
				stream.on('end', resolve);
				for (let i = 0; i < encoded.length; i += size) stream.write(encoded.subarray(i, i + size));
				stream.end();
			});
			assert.deepEqual(received, values, `chunks of ${size}`);
		}
	});

	for (const options of [{}, { getStructures: () => [] }]) test(`a value split across many chunks is not unpacked for each of them${options.getStructures ? ', with getStructures' : ''}`, () => {
		const encoded = Buffer.from(new Packr({ ...notShared, structures: [] }).pack(value));
		const unpackMultiple = Unpackr.prototype.unpackMultiple;
		let calls = 0;
		Unpackr.prototype.unpackMultiple = function () {
			calls++;
			return unpackMultiple.apply(this, arguments);
		};
		try {
			const bytes = Array.from(encoded, (_, i) => encoded.subarray(i, i + 1));
			assert.deepEqual([...decodeIter(bytes, options)], [value]);
		} finally {
			Unpackr.prototype.unpackMultiple = unpackMultiple;
		}
		assert.isAtMost(calls, 2);
	});

	const plainPackr = new Packr({ useRecords: false });
	const integers = Array.from({ length: 64 }, (_, i) => i + 64);
	function readIntegers(reader) {
		for (const integer of integers) {
			assert.equal(reader.unpack(Buffer.from([integer])), integer);
			assert.deepEqual(reader.unpack(Buffer.from([0x81, 0xa1, 0x61, integer])), { a: integer });
			const pairs = Array.from({ length: 16 }, (_, high) => [integer, high]);
			assert.deepEqual(reader.unpack(plainPackr.pack(pairs)), pairs);
		}
		assert.deepEqual(reader.unpack(plainPackr.pack(integers)), integers);
	}
	const twoByteReaders = () => [
		new Unpackr({ ...notShared, structures: [], mapsAsObjects: true }),
		new Unpackr({ maxSharedStructures: 32, maxOwnStructures: 256, getStructures: () => [], mapsAsObjects: true }),
		// a shared structure is there without a definition in the data, so it can not turn an integer into a record
		new Unpackr({ getStructures: () => Object.assign([], { 64: ['shared'] }), mapsAsObjects: true }),
		new StructPackr({ maxOwnStructures: 256, mapsAsObjects: true })
	];

	test('integers from 64 to 127 without records', () => {
		twoByteReaders().forEach(readIntegers);
	});

	test('integers from 64 to 127 after a value with records', () => {
		const encoded = Buffer.from(new Packr({ ...notShared, structures: [] }).pack(value));
		for (const reader of twoByteReaders()) {
			assert.deepEqual(reader.unpack(encoded), value);
			assert.throws(() => reader.unpack(encoded.subarray(0, -1)));
			readIntegers(reader);
		}
	});

	test('integers with structures that the data did not define', () => {
		const definedElsewhere = new Unpackr({ structures: [] });
		definedElsewhere.unpackMultiple(Buffer.from(twoByteDefinition));
		const packed = new Packr({ ...notShared, structures: [], sequential: true });
		packed.pack(newShapes(40));
		for (const reader of [new Unpackr({ structures: definedElsewhere.structures.slice() }), packed]) {
			for (const integers of [[0x60, 1, 8], [0x60, 31, 8], [0x60]]) {
				assert.deepEqual(reader.unpack(plainPackr.pack(integers)), integers);
			}
		}
	});

	// the start of a string, of binary data and of an extension
	for (const highByte of [0xa1, 0xc4, 0xd5]) test(`strings after a record id with the high byte 0x${highByte.toString(16)}`, () => {
		// long enough for the native extractor to be used
		const strings = key => [{ [key]: 'a' }, { [key]: 'z' }, { [key]: 'é' }, 'end', 'x'.repeat(200)];
		const id = 0x20 + (highByte << 5);
		const own = new Packr({ ...notShared, structures: [], maxSharedStructures: id }).pack(strings('own'));
		assert.include([...own], highByte);
		assert.deepEqual(new Unpackr().unpack(own), strings('own'));

		const structures = Array.from({ length: id + 1 }, (_, i) => ['shared' + i]);
		const options = () => ({ maxSharedStructures: id + 1, getStructures: () => structures.map(keys => keys.slice()), saveStructures() {} });
		const shared = new Packr(options()).pack(strings('shared' + id));
		assert.include([...shared], highByte);
		assert.deepEqual(new Unpackr(options()).unpack(shared), strings('shared' + id));
	});

	test('a shared record id cut before its high byte is incomplete', () => {
		const structures = Array.from({ length: 33 }, (_, i) => ['shared' + i]);
		const unpackr = new Unpackr({ getStructures: () => structures });
		assert.deepEqual(unpackr.unpack(Buffer.from([0x60, 0, 1])), { shared32: 1 });
		assert.throws(() => unpackr.unpack(Buffer.from([0x60])), 'Unexpected end of MessagePack data');
	});

	test('integers next to records', () => {
		const unpackr = new Unpackr();
		const read = (length, ...bytes) => unpackr.unpack(Buffer.from([0x90 + length, ...twoByteDefinition, ...bytes]));
		assert.deepEqual(read(2, 0x60, 1, 8), [{ a: 7 }, { a: 8 }]);
		assert.deepEqual(read(3, 0x60, 2), [{ a: 7 }, 0x60, 2]);
		assert.deepEqual(read(3, 0x61, 1), [{ a: 7 }, 0x61, 1]);
		assert.deepEqual(read(3, 0x40, 1), [{ a: 7 }, 0x40, 1]);
		assert.deepEqual(read(2, 0x61), [{ a: 7 }, 0x61]);
		// alone, 0x60 is the start of the defined id
		assert.throws(() => read(2, 0x60), 'Unexpected end of MessagePack data');
	});
});
