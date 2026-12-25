import { assert } from 'chai';
import { Encoder } from '../node-index.js';

const objects = [Object.prototype, Array.prototype, Function.prototype, Object, Array, Array.prototype.push];

suite('property names used by the record encoder', () => {
	const configurations = {
		'own records': () => new Encoder(),
		'shared structures': () => new Encoder({ structures: [] }),
		'limited shared structures': () => new Encoder({ structures: [], maxSharedStructures: 2 }),
		'sequential': () => new Encoder({ sequential: true }),
	};
	// JSON.parse, so that __proto__ is an ordinary property
	const payloads = {
		'Object.prototype': '[{},{"__keys__":1,"constructor":2,"prototype":3,"__proto__":4,"polluted":5}]',
		'Array.prototype': '[{"x":1},{"x":1,"__keys__":1,"__proto__":2,"polluted":3}]',
		'Array': '[{},{"__keys__":1,"constructor":2}]',
		'an array method': '[{},{"__keys__":1,"push":2,"polluted":3}]',
	};
	for (const configuration in configurations) {
		for (const target in payloads) {
			test(`${configuration} can not change ${target}`, () => {
				const before = objects.map(Reflect.ownKeys);
				let after;
				try {
					const encoder = configurations[configuration]();
					if (configuration.startsWith('limited')) encoder.encode([{ b: 1 }, { c: 1 }, { d: 1 }]); // use up the shared structures
					for (let i = 0; i < 3; i++) encoder.encode(JSON.parse(payloads[target]));
				} finally {
					after = objects.map(Reflect.ownKeys);
					objects.forEach((object, i) => {
						for (const key of after[i]) if (!before[i].includes(key)) delete object[key];
					});
				}
				assert.deepEqual(after, before);
			});
		}

		test(`${configuration} round trip a __keys__ property`, () => {
			const encoder = configurations[configuration]();
			const values = [{ a: 1 }, { a: 1, __keys__: 2 }, { a: 1, __keys__: 2, 0: 3 }, { a: 1, __keys__: { length: 4 } }, { __keys__: 5 }, { a: 6 }];
			assert.deepEqual(encoder.decode(encoder.encode(values[1])), values[1]); // before { a: 1 } has a record
			for (let i = 0; i < 3; i++) {
				for (const value of values) assert.deepEqual(encoder.decode(encoder.encode(value)), value);
				if (configuration !== 'sequential') assert.deepEqual(encoder.decode(encoder.encode(values)), values);
			}
		});
	}
});
