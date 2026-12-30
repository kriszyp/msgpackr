var decoder;
try {
	decoder = new TextDecoder();
} catch(error) {}
var src;
var srcEnd;
var position = 0;
var alreadySet;
const EMPTY_ARRAY = [];
const EXTRACTION_FAILED = [];
var strings = EMPTY_ARRAY;
var stringPosition = 0;
var currentUnpackr = {};
var currentStructures;
var srcString;
var srcStringStart = 0;
var srcStringEnd = 0;
var bundledStrings;
var bundlesEnd = 0; // the furthest position that bundled strings were read to
var referenceMap;
var currentExtensions = [];
var dataView;
var arrayAllocationBudget;
// Copying or converting a referenced value adds data that the source only holds once, so a small source can expand
// without bound. This is the approximate number of bytes that one unpack call may add that way.
const MAX_EXPANSION = 0x4000000;
const MAX_COMPILED_KEYS_LENGTH = 0x100000; // referenced keys can repeat, so the source compiled by one call needs a limit
var expansionBudget = MAX_EXPANSION;
var copyAllowance = 0;
var compiledKeysBudget = MAX_COMPILED_KEYS_LENGTH;
var nestedDepth = 0;
var betweenValues = false; // in a forEach callback, where anything unpacked is independent of the sequence
var fragmentEnd = 0;
var defaultOptions = {
	useRecords: false,
	mapsAsObjects: true
};
export class C1Type {}
export const C1 = new C1Type();
C1.name = 'MessagePack 0xC1';
var sequentialMode = false;
var inlineObjectReadThreshold = 2;
var BlockedFunction; // we use search and replace to change the next call to BlockedFunction to avoid CSP issues for

export class Unpackr {
	constructor(options) {
		if (options) {
			if (options.useRecords === false && options.mapsAsObjects === undefined)
				options.mapsAsObjects = true;
			if (options.sequential && options.trusted !== false) {
				options.trusted = true;
				if (!options.structures && options.useRecords != false) {
					options.structures = [];
					if (!options.maxSharedStructures)
						options.maxSharedStructures = 0;
				}
			}
			if (options.structures)
				options.structures.sharedLength = options.structures.length;
			else if (options.getStructures) {
				(options.structures = []).uninitialized = true; // this is what we use to denote an uninitialized structures
				options.structures.sharedLength = 0;
			}
			if (options.int64AsNumber) {
				options.int64AsType = 'number';
			}
		}
		Object.assign(this, options);
	}
	unpack(source, options) {
		if (src) {
			// re-entrant execution, save the state and restore it after we do this unpack
			let start = 0, end = options;
			if (options && typeof options === 'object') {
				start = options.start || 0;
				end = options.end;
			}
			let sourceLength = Math.max((end > 0 ? Math.min(end, source.byteLength) : source.byteLength) - start, 0);
			return saveState(() => {
				clearSource();
				try {
					return this ? this.unpack(source, options) : Unpackr.prototype.unpack.call(defaultOptions, source, options);
				} catch (error) {
					if (error && typeof error == 'object')
						nestedUnpackErrors.add(error);
					throw error;
				}
			}, sourceLength);
		}
		if (!source.buffer && source.constructor === ArrayBuffer)
			source = typeof Buffer !== 'undefined' ? Buffer.from(source) : new Uint8Array(source);
		if (typeof options === 'object') {
			srcEnd = options.end || source.length;
			position = options.start || 0;
		} else {
			position = 0;
			srcEnd = options > -1 ? options : source.length;
		}
		// the native string extractor reads the underlying ArrayBuffer, which can hold other data past this view
		if (srcEnd > source.length) srcEnd = source.length;
		if (!nestedDepth) { // a nested unpack spends from the outer budget, so nesting can not multiply it
			copyAllowance = srcEnd - position;
			expansionBudget = MAX_EXPANSION;
			compiledKeysBudget = MAX_COMPILED_KEYS_LENGTH;
		}
		stringPosition = 0;
		srcStringEnd = 0;
		srcString = null;
		strings = EMPTY_ARRAY;
		bundledStrings = null;
		bundlesEnd = 0;
		src = source;
		// this provides cached access to the data view for a buffer if it is getting reused, which is a recommend
		// technique for getting data from a database where it can be copied into an existing buffer instead of creating
		// new ones
		try {
			dataView = source.dataView || (source.dataView = new DataView(source.buffer, source.byteOffset, source.byteLength));
		} catch(error) {
			// if it doesn't have a buffer, maybe it is the wrong type of object
			src = null;
			if (source instanceof Uint8Array)
				throw error;
			throw new Error('Source must be a Uint8Array or Buffer but was a ' + ((source && typeof source == 'object') ? source.constructor.name : typeof source));
		}
		if (this instanceof Unpackr) {
			currentUnpackr = this;
			if (this.structures) {
				currentStructures = this.structures;
				return checkedRead(options);
			} else if (!currentStructures || currentStructures.length > 0) {
				currentStructures = [];
			}
		} else {
			currentUnpackr = defaultOptions;
			if (!currentStructures || currentStructures.length > 0)
				currentStructures = [];
		}
		return checkedRead(options);
	}
	unpackMultiple(source, forEach) {
		if (src) {
			return saveState(() => {
				clearSource();
				try {
					return this ? this.unpackMultiple(source, forEach) : defaultUnpackr.unpackMultiple(source, forEach);
				} catch (error) {
					if (error && typeof error == 'object')
						nestedUnpackErrors.add(error);
					throw error;
				}
			}, source.byteLength);
		}
		let values, lastPosition = 0;
		try {
			sequentialMode = true;
			let size = source.length;
			let value = this ? this.unpack(source, size) : defaultUnpackr.unpack(source, size);
			if (forEach) {
				let end = position;
				betweenValues = src !== null;
				if (forEach(value, lastPosition, end) === false) return;
				while(end < size) {
					lastPosition = end;
					betweenValues = false;
					value = checkedRead();
					end = position;
					betweenValues = src !== null;
					if (forEach(value, lastPosition, end) === false) {
						return;
					}
				}
			}
			else {
				values = [ value ];
				while(position < size) {
					lastPosition = position;
					values.push(checkedRead());
				}
				return values;
			}
		} catch(error) {
			// a value thrown by an extension need not be an object, and assigning to it would throw a TypeError
			// that hides the original failure (unpack() already leaves such values untouched)
			if (error && typeof error == 'object') {
				error.lastPosition = lastPosition;
				error.values = values;
			}
			throw error;
		} finally {
			sequentialMode = false;
			betweenValues = false;
			clearSource();
		}
	}
	_mergeStructures(loadedStructures, existingStructures) {
		if (this._onLoadedStructures)
			loadedStructures = this._onLoadedStructures(loadedStructures);
		loadedStructures = loadedStructures || [];
		if (Object.isFrozen(loadedStructures))
			loadedStructures = loadedStructures.map(structure => structure.slice(0));
		for (let i = 0, l = loadedStructures.length; i < l; i++) {
			let structure = loadedStructures[i];
			if (structure) {
				structure.isShared = true;
				if (i >= 32)
					structure.highByte = (i - 32) >> 5;
			}
		}
		loadedStructures.sharedLength = loadedStructures.length;
		for (let id in existingStructures || []) {
			if (id >= 0) {
				let structure = loadedStructures[id];
				let existing = existingStructures[id];
				if (existing) {
					if (structure)
						(loadedStructures.restoreStructures || (loadedStructures.restoreStructures = []))[id] = structure;
					loadedStructures[id] = existing;
				}
			}
		}
		return this.structures = loadedStructures;
	}
	decode(source, options) {
		return this.unpack(source, options);
	}
}
export function getPosition() {
	return position;
}
const nestedUnpackErrors = new WeakSet();
export function checkedRead(options) {
	try {
		if (!currentUnpackr.trusted && !sequentialMode) {
			let sharedLength = currentStructures.sharedLength || 0;
			if (sharedLength < currentStructures.length)
				currentStructures.length = sharedLength;
		}
		let result;
		arrayAllocationBudget = srcEnd - position;
		if (currentUnpackr._readStruct && src[position] < 0x40 && src[position] >= 0x20) {
			result = currentUnpackr._readStruct(src, position, srcEnd);
			src = null; // dispose of this so that recursive unpack calls don't save state
			if (!(options && options.lazy) && result)
				result = result.toJSON();
			position = srcEnd;
		} else
			result = read();
		if (bundledStrings) { // bundled strings to skip past
			// going back would read the same values again
			if (position >= bundledStrings.postBundlePosition) throw new Error('Unexpected bundle position');
			position = bundledStrings.postBundlePosition;
			bundledStrings = null;
		}
		if (sequentialMode && position <= srcEnd)
			// we only need to restore the structures if there was an error, but if we completed a read,
			// we can clear this out and keep the structures we read (an over-read is an error, thrown below)
			currentStructures.restoreStructures = null;

		if (position == srcEnd) {
			// finished reading this source, cleanup references
			if (currentStructures && currentStructures.restoreStructures)
				restoreStructures();
			currentStructures = null;
			src = null;
			if (referenceMap)
				referenceMap = null;
		} else if (position > srcEnd) {
			// over read
			throw new Error('Unexpected end of MessagePack data');
		} else if (!sequentialMode) {
			let jsonView;
			try {
				let remaining = 100000; // repeated references are written in full each time
				jsonView = JSON.stringify(result, (key, value) => {
					if (typeof value === 'bigint') value = BigInt.asIntN(128, value) === value ? `${value}n` : 'large bigint';
					remaining -= 1 + key.length + (value && value.type === 'Buffer' && Array.isArray(value.data) ? value.data.length : 0);
					if (typeof value === 'string' || Array.isArray(value)) {
						value = value.slice(0, 100);
						remaining -= value.length;
					}
					if (remaining < 0) throw new Error('Value is too large');
					return value;
				}).slice(0, 100);
			} catch(error) {
				jsonView = '(JSON view not available ' + error + ')';
			}
			throw new Error('Data read, but end of buffer not reached ' + jsonView);
		}
		// else more to read, but we are reading sequentially, so don't clear source yet
		return result;
	} catch(error) {
		if (currentStructures && currentStructures.restoreStructures)
			restoreStructures();
		clearSource();
		classifyIncomplete(error);
		throw error;
	}
}

function classifyIncomplete(error) {
	if (!error || typeof error != 'object')
		return;
	if (position > srcEnd) {
		error.incomplete = true;
	} else if (nestedUnpackErrors.has(error)) {
		// from an extension unpacking embedded data that this source fully contained, so more bytes can't help
		if (error.incomplete)
			error.incomplete = false;
	} else if ((error instanceof RangeError && position + 8 > srcEnd) ||
			(typeof error.message == 'string' && error.message.startsWith('Unexpected end of buffer'))) {
		// a DataView read past the end of the source; these read at most 8 bytes and precede advancing position.
		// A stack overflow (from deeply nested input) is a RangeError too, and fatal unless it lands in this window.
		error.incomplete = true;
	}
}

function restoreStructures() {
	for (let id in currentStructures.restoreStructures) {
		currentStructures[id] = currentStructures.restoreStructures[id];
	}
	currentStructures.restoreStructures = null;
}

export function read() {
	let token = src[position++];
	if (token < 0xa0) {
		if (token < 0x80) {
			if (token < 0x40)
				return token;
			else {
				let structure = currentStructures[token & 0x3f];
				if (!structure && (token >= 0x60 && currentStructures.length > 0x40 || currentUnpackr.getStructures))
					structure = findStructure(token & 0x3f);
				if (structure) {
					if (!structure.read) {
						structure.read = createStructureReader(structure, token & 0x3f);
					}
					return structure.read();
				} else
					return token;
			}
		} else if (token < 0x90) {
			// map
			token -= 0x80;
			if (currentUnpackr.mapsAsObjects) {
				let object = {};
				for (let i = 0; i < token; i++) {
					let key = readKey();
					if (key === '__proto__')
						key = '__proto_';
					object[key] = read();
				}
				return object;
			} else {
				let map = new Map();
				for (let i = 0; i < token; i++) {
					map.set(read(), read());
				}
				return map;
			}
		} else {
			token -= 0x90;
			let array = new Array(token);
			for (let i = 0; i < token; i++) {
				array[i] = read();
			}
			if (currentUnpackr.freezeData)
				return Object.freeze(array);
			return array;
		}
	} else if (token < 0xc0) {
		// fixstr
		let length = token - 0xa0;
		if (srcStringEnd >= position) {
			return srcString.slice(position - srcStringStart, (position += length) - srcStringStart);
		}
		if (srcStringEnd == 0 && srcEnd < 140) {
			// for small blocks, avoiding the overhead of the extract call is helpful
			let string = length < 16 ? shortStringInJS(length) : longStringInJS(length);
			if (string != null)
				return string;
		}
		return readFixedString(length);
	} else {
		let value;
		switch (token) {
			case 0xc0: return null;
			case 0xc1:
				if (bundledStrings) {
					value = read(); // followed by the length of the string in characters (not bytes!)
					// checked first, as the comparison would convert an array to a string
					if (typeof value !== 'number') throw new Error('Invalid bundled string length');
					if (value > 0)
						return bundledStrings[1].slice(bundledStrings.position1, bundledStrings.position1 += value);
					else
						return bundledStrings[0].slice(bundledStrings.position0, bundledStrings.position0 -= value);
				}
				return C1; // "never-used", return special object to denote that
			case 0xc2: return false;
			case 0xc3: return true;
			case 0xc4:
				// bin 8
				value = src[position++];
				if (value === undefined)
					throw new Error('Unexpected end of buffer');
				return readBin(value);
			case 0xc5:
				// bin 16
				value = dataView.getUint16(position);
				position += 2;
				if (value > srcEnd - position) throw endOfMessagePackError(position + value);
				return readBin(value);
			case 0xc6:
				// bin 32
				value = dataView.getUint32(position);
				position += 4;
				if (value > srcEnd - position) throw endOfMessagePackError(position + value);
				return readBin(value);
			case 0xc7:
				// ext 8
				return readExt(src[position++]);
			case 0xc8:
				// ext 16
				value = dataView.getUint16(position);
				position += 2;
				return readExt(value);
			case 0xc9:
				// ext 32
				value = dataView.getUint32(position);
				position += 4;
				return readExt(value);
			case 0xca:
				value = dataView.getFloat32(position);
				if (currentUnpackr.useFloat32 > 2) {
					// this does rounding of numbers that were encoded in 32-bit float to nearest significant decimal digit that could be preserved
					let multiplier = mult10[((src[position] & 0x7f) << 1) | (src[position + 1] >> 7)];
					position += 4;
					return ((multiplier * value + (value > 0 ? 0.5 : -0.5)) >> 0) / multiplier;
				}
				position += 4;
				return value;
			case 0xcb:
				value = dataView.getFloat64(position);
				position += 8;
				return value;
			// uint handlers
			case 0xcc:
				return src[position++];
			case 0xcd:
				value = dataView.getUint16(position);
				position += 2;
				return value;
			case 0xce:
				value = dataView.getUint32(position);
				position += 4;
				return value;
			case 0xcf:
				if (currentUnpackr.int64AsType === 'number') {
					value = dataView.getUint32(position) * 0x100000000;
					value += dataView.getUint32(position + 4);
				} else if (currentUnpackr.int64AsType === 'string') {
					value = dataView.getBigUint64(position).toString();
				} else if (currentUnpackr.int64AsType === 'auto') {
					value = dataView.getBigUint64(position);
					if (value<=BigInt(2)<<BigInt(52)) value=Number(value);
				} else
					value = dataView.getBigUint64(position);
				position += 8;
				return value;

			// int handlers
			case 0xd0:
				return dataView.getInt8(position++);
			case 0xd1:
				value = dataView.getInt16(position);
				position += 2;
				return value;
			case 0xd2:
				value = dataView.getInt32(position);
				position += 4;
				return value;
			case 0xd3:
				if (currentUnpackr.int64AsType === 'number') {
					value = dataView.getInt32(position) * 0x100000000;
					value += dataView.getUint32(position + 4);
				} else if (currentUnpackr.int64AsType === 'string') {
					value = dataView.getBigInt64(position).toString();
				} else if (currentUnpackr.int64AsType === 'auto') {
					value = dataView.getBigInt64(position);
					if (value>=BigInt(-2)<<BigInt(52)&&value<=BigInt(2)<<BigInt(52)) value=Number(value);
				} else
					value = dataView.getBigInt64(position);
				position += 8;
				return value;

			case 0xd4:
				// fixext 1
				value = src[position++];
				if (value == 0x72) {
					return recordDefinition(src[position++] & 0x3f);
				} else {
					let extension = currentExtensions[value];
					if (extension) {
						if (extension.read) {
							position++; // skip filler byte
							return extension.read(read());
						} else if (extension.noBuffer) {
							position++; // skip filler byte
							return extension();
						} else {
							if (position >= srcEnd) throw endOfMessagePackError();
							return extension(src.subarray(position, ++position));
						}
					} else
						throw new Error('Unknown extension ' + value);
				}
			case 0xd5:
				// fixext 2
				value = src[position];
				if (value == 0x72) {
					position++;
					return recordDefinition(src[position++] & 0x3f, src[position++]);
				} else
					return readExt(2);
			case 0xd6:
				// fixext 4
				return readExt(4);
			case 0xd7:
				// fixext 8
				return readExt(8);
			case 0xd8:
				// fixext 16
				return readExt(16);
			case 0xd9:
			// str 8
				value = src[position++];
				if (srcStringEnd >= position) {
					return srcString.slice(position - srcStringStart, (position += value) - srcStringStart);
				}
				return readString8(value);
			case 0xda:
			// str 16
				value = dataView.getUint16(position);
				position += 2;
				if (value > srcEnd - position) throw endOfMessagePackError(position + value);
				if (srcStringEnd >= position) {
					return srcString.slice(position - srcStringStart, (position += value) - srcStringStart);
				}
				return readString16(value);
			case 0xdb:
			// str 32
				value = dataView.getUint32(position);
				position += 4;
				if (value > srcEnd - position) throw endOfMessagePackError(position + value);
				if (srcStringEnd >= position) {
					return srcString.slice(position - srcStringStart, (position += value) - srcStringStart);
				}
				return readString32(value);
			case 0xdc:
			// array 16
				value = dataView.getUint16(position);
				position += 2;
				return readArray(value);
			case 0xdd:
			// array 32
				value = dataView.getUint32(position);
				position += 4;
				return readArray(value);
			case 0xde:
			// map 16
				value = dataView.getUint16(position);
				position += 2;
				return readMap(value);
			case 0xdf:
			// map 32
				value = dataView.getUint32(position);
				position += 4;
				return readMap(value);
			default: // negative int
				if (token >= 0xe0)
					return token - 0x100;
				if (token === undefined) throw endOfMessagePackError();
				throw new Error('Unknown MessagePack token ' + token);

		}
	}
}
const validName = /^[a-zA-Z_$][a-zA-Z\d_$]*$/;
function createStructureReader(structure, firstId) {
	function readObject() {
		// This initial function is quick to instantiate, but runs slower. After several iterations pay the cost to build the faster function
		if (readObject.count++ > inlineObjectReadThreshold && spendCompiledKeys(structure)) {
			let optimizedReadObject;
			try {
				optimizedReadObject = structure.read = (new Function('r', 'return function(){return ' + (currentUnpackr.freezeData ? 'Object.freeze' : '') +
					'({' + structure.map(key => key === '__proto__' ? '__proto_:r()' : validName.test(key) ? key + ':r()' : ('[' + JSON.stringify(key) + ']:r()')).join(',') + '})}'))(read);
			} catch(error) {
				// in CF workers, the new Function call could begin to fail at any point in time
				inlineObjectReadThreshold = Infinity; // disable going forward
				return readObject(); // recursively try again
			}
			structure.read0 = optimizedReadObject; // keep the un-wrapped body reader in sync
			if (structure.highByte === 0)
				structure.read = createSecondByteReader(firstId, structure.read);
			return optimizedReadObject(); // second byte is already read, if there is one so immediately read object
		}
		let object = {};
		for (let i = 0, l = structure.length; i < l; i++) {
			let key = structure[i];
			if (key === '__proto__')
				key = '__proto_';
			object[key] = read();
		}
		if (currentUnpackr.freezeData)
			return Object.freeze(object);
		return object;
	}
	readObject.count = 0;
	// read0 is the un-wrapped body reader: it reads the record's values directly without
	// consuming a leading high byte. recordDefinition uses it for the immediate read that follows
	// a record definition (the high byte, if present, was already consumed). For highByte === 0
	// structures the public reader is a second-byte reader (used by later references), but the
	// definition read itself must not consume that byte.
	structure.read0 = readObject;
	if (structure.highByte === 0) {
		return createSecondByteReader(firstId, readObject);
	}
	return readObject;
}

function spendCompiledKeys(structure) {
	let keysLength = structure.reduce((total, key) => total + key.length + 10, 0); // with the code for each property
	if (keysLength > compiledKeysBudget) {
		structure.read0.count = -100; // the budget may be sufficient in a later unpack call
		return false;
	}
	compiledKeysBudget -= keysLength;
	return true;
}

const createSecondByteReader = (firstId, read0) => {
	return function() {
		let highByte = readHighByte();
		if (highByte === 0)
			return read0();
		let id = firstId < 32 ? -(firstId + (highByte << 5)) : firstId + (highByte << 5);
		let structure = currentStructures[id] || loadStructures()[id];
		if (!structure) {
			throw new Error('Record id is not defined for ' + id);
		}
		if (!structure.read)
			structure.read = createStructureReader(structure, firstId);
		return structure.read();
	};
};

function readHighByte() {
	if (position >= srcEnd) throw endOfMessagePackError();
	let highByte = src[position++];
	if (highByte >= 0xa0 && (strings !== EMPTY_ARRAY || srcStringEnd)) {
		// the native extractor takes such a byte for the start of a value, so the strings it read ahead of here are wrong
		strings = EXTRACTION_FAILED;
		srcStringEnd = 0;
	}
	return highByte;
}

function findStructure(firstId) {
	if (firstId >= 0x20 && currentStructures.length > 0x40) {
		if (position < srcEnd) {
			let structure = definedStructure(currentStructures, firstId + (src[position] << 5));
			if (structure) {
				readHighByte();
				return structure;
			}
		} else if (startsDefinedId(currentStructures, firstId))
			throw endOfMessagePackError();
	}
	return currentUnpackr.getStructures && loadStructures()[firstId];
}

// Without a definition in the data, a first byte with an empty slot is an integer. Shared structures (below sharedLength)
// and those that this instance only packed (which have no reader yet) are there without one.
function definedStructure(structures, id) {
	let structure = id >= (structures.sharedLength || 0) && structures[id];
	return structure && structure.read ? structure : undefined;
}

function startsDefinedId(structures, firstId) {
	for (let id = firstId + 0x20; id < structures.length; id += 0x20) {
		if (definedStructure(structures, id)) return true;
	}
	return false;
}

export function loadStructures() {
	let loadedStructures = saveState(() => {
		// save the state in case getStructures modifies our buffer
		src = null;
		return currentUnpackr.getStructures();
	}, 0, true);
	return currentStructures = currentUnpackr._mergeStructures(loadedStructures, currentStructures);
}

var readFixedString = readStringJS;
var readString8 = readStringJS;
var readString16 = readStringJS;
var readString32 = readStringJS;
export let isNativeAccelerationEnabled = false;

export function setExtractor(extractStrings) {
	isNativeAccelerationEnabled = true;
	readFixedString = readString(1);
	readString8 = readString(2);
	readString16 = readString(3);
	readString32 = readString(5);
	// kept out of readString, where a try block measurably slowed string-heavy unpacking
	function tryExtractStrings(start, end, buffer) {
		try {
			return extractStrings(start, end, buffer);
		} catch (error) {
			return EXTRACTION_FAILED;
		}
	}
	function readString(headerLength) {
		return function readString(length) {
			let string = strings[stringPosition++];
			if (string == null) {
				if (bundledStrings || strings === EXTRACTION_FAILED)
					return readStringJS(length);
				let byteOffset = src.byteOffset;
				let extraction = tryExtractStrings(position - headerLength + byteOffset, srcEnd + byteOffset, src.buffer);
				if (extraction === EXTRACTION_FAILED) {
					// the extractor scans ahead to srcEnd and fails on any truncated value there, even a later one,
					// so read the rest of this source in JS, which fails where the bytes actually run out
					strings = EXTRACTION_FAILED;
					return readStringJS(length);
				}
				if (typeof extraction == 'string') {
					string = extraction;
					strings = EMPTY_ARRAY;
				} else {
					strings = extraction;
					stringPosition = 1;
					srcStringEnd = 1; // even if a utf-8 string was decoded, must indicate we are in the midst of extracted strings and can't skip strings
					string = strings[0];
					if (string === undefined)
						throw new Error('Unexpected end of buffer');
				}
			}
			let srcStringLength = string.length;
			if (srcStringLength <= length) {
				position += length;
				return string;
			}
			srcString = string;
			srcStringStart = position;
			srcStringEnd = position + srcStringLength;
			position += length;
			return string.slice(0, length); // we know we just want the beginning
		};
	}
}
function readStringJS(length) {
	let result;
	if (length < 16) {
		if (result = shortStringInJS(length))
			return result;
	}
	if (length > 64 && decoder)
		return decoder.decode(src.subarray(position, position += length));
	const end = position + length;
	const units = [];
	result = '';
	while (position < end) {
		const byte1 = src[position++];
		if ((byte1 & 0x80) === 0) {
			// 1 byte
			units.push(byte1);
		} else if ((byte1 & 0xe0) === 0xc0) {
			// 2 bytes
			if (byte1 < 0xc2 || position >= end || (src[position] & 0xc0) !== 0x80) {
				units.push(0xFFFD);
			} else {
				const byte2 = src[position++] & 0x3f;
				units.push(((byte1 & 0x1f) << 6) | byte2);
			}
		} else if ((byte1 & 0xf0) === 0xe0) {
			// 3 bytes
			const byte2 = position < end ? src[position] : 0;
			if (position >= end || (byte2 & 0xc0) !== 0x80 ||
				(byte1 === 0xe0 && byte2 < 0xa0) || (byte1 === 0xed && byte2 >= 0xa0)) {
				units.push(0xFFFD);
			} else {
				position++;
				if (position >= end || (src[position] & 0xc0) !== 0x80) {
					units.push(0xFFFD);
				} else {
					const byte3 = src[position++] & 0x3f;
					units.push(((byte1 & 0x1f) << 12) | ((byte2 & 0x3f) << 6) | byte3);
				}
			}
		} else if ((byte1 & 0xf8) === 0xf0) {
			// 4 bytes
			const byte2 = position < end ? src[position] : 0;
			if (byte1 > 0xf4 || position >= end || (byte2 & 0xc0) !== 0x80 ||
				(byte1 === 0xf0 && byte2 < 0x90) || (byte1 === 0xf4 && byte2 >= 0x90)) {
				units.push(0xFFFD);
			} else {
				position++;
				if (position >= end || (src[position] & 0xc0) !== 0x80) {
					units.push(0xFFFD);
				} else {
					const byte3 = src[position++] & 0x3f;
					if (position >= end || (src[position] & 0xc0) !== 0x80) {
						units.push(0xFFFD);
					} else {
						const byte4 = src[position++] & 0x3f;
						let unit = ((byte1 & 0x07) << 0x12) | ((byte2 & 0x3f) << 0x0c) | (byte3 << 0x06) | byte4;
						unit -= 0x10000;
						units.push(((unit >>> 10) & 0x3ff) | 0xd800);
						units.push(0xdc00 | (unit & 0x3ff));
					}
				}
			}
		} else {
			units.push(0xFFFD); // replacement character for invalid lead byte
		}

		if (units.length >= 0x1000) {
			result += fromCharCode.apply(String, units);
			units.length = 0;
		}
	}

	if (units.length > 0) {
		result += fromCharCode.apply(String, units);
	}

	return result;
}
export function readString(source, start, length) {
	let existingSrc = src;
	src = source;
	position = start;
	try {
		return readStringJS(length);
	} finally {
		src = existingSrc;
	}
}

// end: the least offset the value must reach, from a length header that runs past srcEnd. As missingBytes it
// lets a stream wait for that many more bytes before unpacking again. A header itself read past srcEnd came
// from bytes after an end argument, so it says nothing about the value.
function endOfMessagePackError(end) {
	let error = new Error('Unexpected end of MessagePack data');
	error.incomplete = true;
	if (end > srcEnd && position <= srcEnd)
		error.missingBytes = end - srcEnd;
	return error;
}

function readArray(length) {
	// every element occupies at least one byte, so a length beyond what remains in the source can never
	// be satisfied; check before allocating so a small header can not force a large allocation. Nested
	// arrays each pass that per-array check yet still pre-allocate, so also spend from a per-decode
	// budget of the remaining bytes -- the summed lengths of any valid tree stay under it
	if (length > srcEnd - position || (arrayAllocationBudget -= length) < 0) throw endOfMessagePackError(position + length);
	let array = new Array(length);
	for (let i = 0; i < length; i++) {
		array[i] = read();
	}
	if (currentUnpackr.freezeData)
		return Object.freeze(array);
	return array;
}

function readMap(length) {
	if (length > (srcEnd - position) / 2) throw endOfMessagePackError(position + 2 * length); // each entry needs at least two bytes
	if (currentUnpackr.mapsAsObjects) {
		let object = {};
		for (let i = 0; i < length; i++) {
			let key = readKey();
			if (key === '__proto__')
				key = '__proto_';
			object[key] = read();
		}
		return object;
	} else {
		let map = new Map();
		for (let i = 0; i < length; i++) {
			map.set(read(), read());
		}
		return map;
	}
}

var fromCharCode = String.fromCharCode;
function longStringInJS(length) {
	let start = position;
	if (src.latin1Slice) {
		let end = start + length;
		if (end > srcEnd)
			return;
		for (let i = start; i < end; i++) {
			if ((src[i] & 0x80) > 0)
				return;
		}
		position = end;
		return src.latin1Slice(start, end);
	}
	let bytes = new Array(length);
	for (let i = 0; i < length; i++) {
		const byte = src[position++];
		if ((byte & 0x80) > 0) {
			position = start;
			return;
		}
		bytes[i] = byte;
	}
	return fromCharCode.apply(String, bytes);
}
function shortStringInJS(length) {
	if (length < 4) {
		if (length < 2) {
			if (length === 0)
				return '';
			else {
				let a = src[position++];
				if ((a & 0x80) > 1) {
					position -= 1;
					return;
				}
				return fromCharCode(a);
			}
		} else {
			let a = src[position++];
			let b = src[position++];
			if ((a & 0x80) > 0 || (b & 0x80) > 0) {
				position -= 2;
				return;
			}
			if (length < 3)
				return fromCharCode(a, b);
			let c = src[position++];
			if ((c & 0x80) > 0) {
				position -= 3;
				return;
			}
			return fromCharCode(a, b, c);
		}
	} else {
		let a = src[position++];
		let b = src[position++];
		let c = src[position++];
		let d = src[position++];
		if ((a & 0x80) > 0 || (b & 0x80) > 0 || (c & 0x80) > 0 || (d & 0x80) > 0) {
			position -= 4;
			return;
		}
		if (length < 6) {
			if (length === 4)
				return fromCharCode(a, b, c, d);
			else {
				let e = src[position++];
				if ((e & 0x80) > 0) {
					position -= 5;
					return;
				}
				return fromCharCode(a, b, c, d, e);
			}
		} else if (length < 8) {
			let e = src[position++];
			let f = src[position++];
			if ((e & 0x80) > 0 || (f & 0x80) > 0) {
				position -= 6;
				return;
			}
			if (length < 7)
				return fromCharCode(a, b, c, d, e, f);
			let g = src[position++];
			if ((g & 0x80) > 0) {
				position -= 7;
				return;
			}
			return fromCharCode(a, b, c, d, e, f, g);
		} else {
			let e = src[position++];
			let f = src[position++];
			let g = src[position++];
			let h = src[position++];
			if ((e & 0x80) > 0 || (f & 0x80) > 0 || (g & 0x80) > 0 || (h & 0x80) > 0) {
				position -= 8;
				return;
			}
			if (length < 10) {
				if (length === 8)
					return fromCharCode(a, b, c, d, e, f, g, h);
				else {
					let i = src[position++];
					if ((i & 0x80) > 0) {
						position -= 9;
						return;
					}
					return fromCharCode(a, b, c, d, e, f, g, h, i);
				}
			} else if (length < 12) {
				let i = src[position++];
				let j = src[position++];
				if ((i & 0x80) > 0 || (j & 0x80) > 0) {
					position -= 10;
					return;
				}
				if (length < 11)
					return fromCharCode(a, b, c, d, e, f, g, h, i, j);
				let k = src[position++];
				if ((k & 0x80) > 0) {
					position -= 11;
					return;
				}
				return fromCharCode(a, b, c, d, e, f, g, h, i, j, k);
			} else {
				let i = src[position++];
				let j = src[position++];
				let k = src[position++];
				let l = src[position++];
				if ((i & 0x80) > 0 || (j & 0x80) > 0 || (k & 0x80) > 0 || (l & 0x80) > 0) {
					position -= 12;
					return;
				}
				if (length < 14) {
					if (length === 12)
						return fromCharCode(a, b, c, d, e, f, g, h, i, j, k, l);
					else {
						let m = src[position++];
						if ((m & 0x80) > 0) {
							position -= 13;
							return;
						}
						return fromCharCode(a, b, c, d, e, f, g, h, i, j, k, l, m);
					}
				} else {
					let m = src[position++];
					let n = src[position++];
					if ((m & 0x80) > 0 || (n & 0x80) > 0) {
						position -= 14;
						return;
					}
					if (length < 15)
						return fromCharCode(a, b, c, d, e, f, g, h, i, j, k, l, m, n);
					let o = src[position++];
					if ((o & 0x80) > 0) {
						position -= 15;
						return;
					}
					return fromCharCode(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o);
				}
			}
		}
	}
}

function readOnlyJSString() {
	let token = src[position++];
	let length;
	if (token < 0xc0) {
		// fixstr
		length = token - 0xa0;
	} else {
		switch(token) {
			case 0xd9:
			// str 8
				length = src[position++];
				break;
			case 0xda:
			// str 16
				length = dataView.getUint16(position);
				position += 2;
				break;
			case 0xdb:
			// str 32
				length = dataView.getUint32(position);
				position += 4;
				break;
			default:
				throw new Error('Expected string');
		}
	}
	let end = position + (length < 0 ? 1 : length); // an invalid token has a negative length, and reads one byte
	if (!(end <= srcEnd)) throw endOfMessagePackError(end); // or the length itself is missing
	// any number of bundles can refer to the same strings, and only the first read of them is not expansion
	if (length > 0 && position < bundlesEnd) spendCopy(Math.min(length, bundlesEnd - position), 1);
	if (end > bundlesEnd) bundlesEnd = end;
	return readStringJS(length);
}


function readBin(length) {
	return currentUnpackr.copyBuffers ?
		// specifically use the copying slice (not the node one)
		Uint8Array.prototype.slice.call(src, position, position += length) :
		src.subarray(position, position += length);
}
function readExt(length) {
	// the payload is handed to the extension, so it must be complete
	if (length >= srcEnd - position) throw endOfMessagePackError(position + 1 + length);
	let type = src[position++];
	if (currentExtensions[type]) {
		let end;
		return currentExtensions[type](src.subarray(position, end = (position += length)), (readPosition) => {
			position = readPosition;
			try {
				return read();
			} finally {
				position = end;
			}
		});
	}
	else
		throw new Error('Unknown extension type ' + type);
}

var keyCache = new Array(4096);
function readKey() {
	let length = src[position++];
	if (length >= 0xa0 && length < 0xc0) {
		// fixstr, potentially use key cache
		length = length - 0xa0;
		if (srcStringEnd >= position) // if it has been extracted, must use it (and faster anyway)
			return srcString.slice(position - srcStringStart, (position += length) - srcStringStart);
		else if (!(srcStringEnd == 0 && srcEnd < 180))
			return readFixedString(length);
	} else { // not cacheable, go back and do a standard read
		position--;
		return asSafeString(read());
	}
	if (length > srcEnd - position) throw endOfMessagePackError(position + length);
	let key = ((length << 5) ^ (length > 1 ? dataView.getUint16(position) : length > 0 ? src[position] : 0)) & 0xfff;
	let entry = keyCache[key];
	let checkPosition = position;
	let end = position + length - 3;
	let chunk;
	let i = 0;
	if (entry && entry.bytes == length) {
		while (checkPosition < end) {
			chunk = dataView.getUint32(checkPosition);
			if (chunk != entry[i++]) {
				checkPosition = 0x70000000;
				break;
			}
			checkPosition += 4;
		}
		end += 3;
		while (checkPosition < end) {
			chunk = src[checkPosition++];
			if (chunk != entry[i++]) {
				checkPosition = 0x70000000;
				break;
			}
		}
		if (checkPosition === end) {
			position = checkPosition;
			return entry.string;
		}
		end -= 3;
		checkPosition = position;
	}
	entry = [];
	keyCache[key] = entry;
	entry.bytes = length;
	while (checkPosition < end) {
		chunk = dataView.getUint32(checkPosition);
		entry.push(chunk);
		checkPosition += 4;
	}
	end += 3;
	while (checkPosition < end) {
		chunk = src[checkPosition++];
		entry.push(chunk);
	}
	// for small blocks, avoiding the overhead of the extract call is helpful
	let string = length < 16 ? shortStringInJS(length) : longStringInJS(length);
	if (string != null)
		return entry.string = string;
	return entry.string = readFixedString(length);
}

// Account for copying unpacked data. Without references every item copied was read from its own byte of the source, so
// only the copies beyond the source size are expansion.
function spendCopy(count, bytesPerItem) {
	if (!(count > 0)) return;
	let excess = count - copyAllowance;
	if (excess > 0) {
		// compared before spending, as an extension may catch the error and continue
		if (excess * bytesPerItem > expansionBudget)
			throw new Error(`Expansion of repeated references exceeds ${MAX_EXPANSION} bytes`);
		expansionBudget -= excess * bytesPerItem;
		copyAllowance = 0;
	} else
		copyAllowance = -excess;
}
// A reference to a large bigint takes a few bytes, but each conversion makes a new string.
function bigintToString(value) {
	// charged first, as this is much slower than a copy; each source byte makes up to three digits
	spendCopy(BigInt.asIntN(65, value) === value ? 7 : Math.ceil(value.toString(16).length * 0.4), 24);
	return value.toString();
}
// Converting an array to a string takes exponential time if it has nested references to the same arrays.
function scalar(value) {
	if (value !== null && typeof value === 'object')
		throw new Error('Invalid extension content, expected a primitive value but got an object');
	return typeof value === 'bigint' ? bigintToString(value) : value;
}

function asSafeString(property) {
	// protect against expensive (DoS) string conversions
	if (typeof property === 'string') return property;
	if (typeof property === 'bigint') return bigintToString(property);
	if (typeof property === 'number' || typeof property === 'boolean') return property.toString();
	if (property == null) return property + '';
	if (currentUnpackr.allowArraysInMapKeys && Array.isArray(property)) {
		spendCopy(property.reduce((total, item) => total + (Array.isArray(item) ? item.length + 1 : 1), 0), 32);
		let items = property.flat();
		if (items.every(item => ['string', 'number', 'boolean', 'bigint'].includes(typeof item))) {
			spendCopy(items.reduce((total, item) => total + (typeof item === 'string' && item.length > 20 ? item.length : 0), 0), 1);
			return items.map(asSafeString).toString();
		}
	}
	throw new Error(`Invalid property type for record: ${typeof property}. A MessagePack map with non-string keys can be decoded as a Map with mapsAsObjects: false`);
}
// the registration of the record definition extension (as "r")
const recordDefinition = (id, highByte) => {
	let keys = readExtensionArray();
	spendCopy(keys.length, 32);
	let structure = keys.map(asSafeString); // ensure that all keys are strings and that the array is mutable
	let firstByte = id;
	if (highByte !== undefined) {
		id = id < 32 ? -((highByte << 5) + id) : ((highByte << 5) + id);
		structure.highByte = highByte;
	}
	let existingStructure = currentStructures[id];
	// If it is a shared structure, we need to restore any changes after reading.
	// Also in sequential mode, we may get incomplete reads and thus errors, and we need to restore
	// to the state prior to an incomplete read in order to properly resume, including ids that were undefined.
	if (sequentialMode || existingStructure && existingStructure.isShared) {
		let restore = currentStructures.restoreStructures || (currentStructures.restoreStructures = []);
		if (!(id in restore)) // the first is from before this read
			restore[id] = existingStructure;
	}
	currentStructures[id] = structure;
	structure.read = createStructureReader(structure, firstByte);
	// The high byte (if any) was already consumed as the `highByte` argument above, so read the
	// record body directly. Going through structure.read (a second-byte reader when highByte === 0)
	// would misinterpret the first value byte as a high byte — corrupting two-byte own-record
	// definitions (0xd5 0x72 ...). createStructureReader stashes the un-wrapped body reader on
	// structure.read0 precisely for this immediate post-definition read.
	return (structure.read0 || structure.read)();
};
currentExtensions[0] = () => {}; // notepack defines extension 0 to mean undefined, so use that as the default here
currentExtensions[0].noBuffer = true;

currentExtensions[0x42] = data => {
	let headLength = (data.byteLength % 8) || 8;
	let head = BigInt(data[0] & 0x80 ? data[0] - 0x100 : data[0]);
	for (let i = 1; i < headLength; i++) {
		head <<= BigInt(8);
		head += BigInt(data[i]);
	}
	if (data.byteLength !== headLength) {
		let view = new DataView(data.buffer, data.byteOffset, data.byteLength);
		let decode = (start, end) => {
			let length = end - start;
			if (length <= 40) {
				let out = view.getBigUint64(start);
				for (let i = start + 8; i < end; i += 8) {
					out <<= BigInt(64);
					out |= view.getBigUint64(i);
				}
				return out;
			}
			// if (length === 8) return view.getBigUint64(start)
			let middle = start + (length >> 4 << 3);
			let left = decode(start, middle);
			let right = decode(middle, end);
			return (left << BigInt((end - middle) * 8)) | right;
		};
		head = (head << BigInt((view.byteLength - headLength) * 8)) | decode(headLength, view.byteLength);
	}
	return head;
};

let errors = {
	Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError, AggregateError: typeof AggregateError === 'function' ? AggregateError : null,
};
currentExtensions[0x65] = () => {
	let [name, message, cause, aggregated] = readExtensionArray();
	message = message !== null && typeof message === 'object' ? '[object Object]' : scalar(message);
	if (name === 'AggregateError' && errors.AggregateError) {
		// AggregateError(errors, message, options): the flat [name, message, cause] shape used for
		// other errors would put the message where the iterable goes, which is how a round-tripped
		// AggregateError ended up with message "[object Object]" and errors spelling out the message.
		// A payload written before errors were carried has only three entries; give it an empty list.
		let error = new errors.AggregateError([], message, { cause });
		if (aggregated) error.errors = aggregated; // the constructor would copy it, and it can be a shared reference
		return error;
	}
	if (typeof name !== 'string' || !errors[name]) {
		let error = Error(message, { cause });
		if (name === null || typeof name !== 'object') error.name = scalar(name); // reading the stack converts it to a string
		return error;
	}
	return errors[name](message, { cause });
};
function readExtensionArray() {
	let data = read();
	if (!Array.isArray(data)) throw new Error('Extension content must be an array');
	return data;
}

currentExtensions[0x69] = (data) => {
	// id extension (for structured clones)
	if (currentUnpackr.structuredClone === false) throw new Error('Structured clone extension is disabled');
	let id = dataView.getUint32(position - 4);
	if (!referenceMap)
		referenceMap = new Map();
	let token = src[position];
	let target;
	// TODO: handle any other types that can cycle and make the code more robust if there are other extensions
	if (token >= 0x90 && token < 0xa0 || token == 0xdc || token == 0xdd)
		target = [];
	else if (token >= 0x80 && token < 0x90 || token == 0xde || token == 0xdf)
		target = new Map();
	else if ((token >= 0xd4 && token <= 0xd8 || token >= 0xc7 && token <= 0xc9) &&
			src[position + (token >= 0xd4 ? 1 : token === 0xc7 ? 2 : token === 0xc8 ? 3 : 5)] === 0x73)
		target = new Set();
	else
		target = {};

	let refEntry = { target }; // a placeholder object
	referenceMap.set(id, refEntry);
	let targetProperties = read(); // read the next value as the target object to id
	if (!refEntry.used) {
		// no cycle, can just use the returned read object
		return refEntry.target = targetProperties; // replace the placeholder with the real one
	} else {
		// there is a cycle, so we have to assign properties to original target
		if (targetProperties !== null && typeof targetProperties === 'object') {
			// nested ids can each copy the same value
			spendCopy(Array.isArray(targetProperties) ? targetProperties.length : Object.keys(targetProperties).length, 64);
			Object.assign(target, targetProperties);
		}
	}

	// copy over map/set entries if we're able to
	if (target instanceof Map)
		for (let [k, v] of targetProperties.entries()) target.set(k, v);
	if (target instanceof Set)
		for (let i of Array.from(targetProperties)) target.add(i);
	return target;
};

currentExtensions[0x70] = (data) => {
	// pointer extension (for structured clones)
	if (currentUnpackr.structuredClone === false) throw new Error('Structured clone extension is disabled');
	let id = dataView.getUint32(position - 4);
	let refEntry = referenceMap.get(id);
	refEntry.used = true;
	return refEntry.target;
};

currentExtensions[0x73] = () => {
	let values = readExtensionArray();
	spendCopy(values.length, 32);
	return new Set(values);
};

export const typedArrays = ['Int8','Uint8','Uint8Clamped','Int16','Uint16','Int32','Uint32','Float32','Float64','BigInt64','BigUint64'].map(type => type + 'Array');

let glbl = typeof globalThis === 'object' ? globalThis : window;
currentExtensions[0x74] = (data) => {
	let typeCode = data[0];
	// we always have to slice to get a new ArrayBuffer that is aligned
	let buffer = Uint8Array.prototype.slice.call(data, 1).buffer;

	let typedArrayName = typedArrays[typeCode];
	if (!typedArrayName) {
		if (typeCode === 16) return buffer;
		if (typeCode === 17) return new DataView(buffer);
		throw new Error('Could not find typed array for code ' + typeCode);
	}
	return new glbl[typedArrayName](buffer);
};
currentExtensions[0x78] = () => {
	let [source, flags] = readExtensionArray();
	if (typeof source === 'string') spendCopy(source.length, 1);
	return new RegExp(scalar(source), scalar(flags));
};
const TEMP_BUNDLE = [];
currentExtensions[0x62] = (data) => {
	let dataSize = (data[0] << 24) + (data[1] << 16) + (data[2] << 8) + data[3];
	let dataPosition = position;
	position += dataSize - data.length;
	bundledStrings = TEMP_BUNDLE;
	bundledStrings = [readOnlyJSString(), readOnlyJSString()];
	bundledStrings.position0 = 0;
	bundledStrings.position1 = 0;
	bundledStrings.postBundlePosition = position;
	position = dataPosition;
	return read();
};

currentExtensions[0xff] = (data) => {
	// 32-bit date extension
	if (data.length == 4)
		return new Date((data[0] * 0x1000000 + (data[1] << 16) + (data[2] << 8) + data[3]) * 1000);
	else if (data.length == 8)
		return new Date(
			((data[0] << 22) + (data[1] << 14) + (data[2] << 6) + (data[3] >> 2)) / 1000000 +
			((data[3] & 0x3) * 0x100000000 + data[4] * 0x1000000 + (data[5] << 16) + (data[6] << 8) + data[7]) * 1000);
	else if (data.length == 12)
		return new Date(
			((data[0] << 24) + (data[1] << 16) + (data[2] << 8) + data[3]) / 1000000 +
			(((data[4] & 0x80) ? -0x1000000000000 : 0) + data[6] * 0x10000000000 + data[7] * 0x100000000 + data[8] * 0x1000000 + (data[9] << 16) + (data[10] << 8) + data[11]) * 1000);
	else
		return new Date('invalid');
};
// registration of bulk record definition?
// currentExtensions[0x52] = () =>

const copiedSources = new WeakSet();
function saveState(callback, sourceLength, loading) {
	let independent = betweenValues || loading;
	let nestedAllowance = 0;
	if (!independent) {
		if (!(sourceLength >= 0 && sourceLength < Infinity)) sourceLength = 0;
		// an embedded source is part of the outer source, so unpacking it again (from a reference) is expansion
		nestedAllowance = Math.min(sourceLength, copyAllowance);
		spendCopy(sourceLength, 1);
	}
	if (currentUnpackr && currentUnpackr._onSaveState)
		currentUnpackr._onSaveState();
	let savedSrcEnd = srcEnd;
	let savedPosition = position;
	let savedStringPosition = stringPosition;
	let savedSrcStringStart = srcStringStart;
	let savedSrcStringEnd = srcStringEnd;
	let savedSrcString = srcString;
	let savedStrings = strings;
	let savedReferenceMap = referenceMap;
	let savedBundledStrings = bundledStrings;
	let savedBundlesEnd = bundlesEnd;
	let savedArrayAllocationBudget = arrayAllocationBudget;

	// TODO: We may need to revisit this if we do more external calls to user code (since it could be slow)
	let savedSrc = src;
	if (betweenValues || !copiedSources.has(src)) { // we copy the data in case it changes while external data is processed
		savedSrc = new Uint8Array(src.slice(0, srcEnd));
		copiedSources.add(savedSrc);
	}
	let savedStructures = currentStructures;
	let savedStructuresContents = currentStructures.slice(0, currentStructures.length);
	let savedPackr = currentUnpackr;
	let savedSequentialMode = sequentialMode;
	let savedFragmentEnd = fragmentEnd;
	let savedCopyAllowance = copyAllowance;
	let savedNestedDepth = nestedDepth;
	let savedBetweenValues = betweenValues;
	let savedExpansionBudget = expansionBudget;
	let savedCompiledKeysBudget = compiledKeysBudget;
	fragmentEnd = 0;
	nestedDepth = independent ? 0 : nestedDepth + 1; // at zero, each unpack starts with its own budget
	betweenValues = false;
	copyAllowance = nestedAllowance;
	try {
		return callback();
	} catch (error) {
		// the callback decodes its own source (a stored structures blob, or an extension's embedded data), so a
		// truncation there cannot be completed by more of the outer input; classifyIncomplete() clears the flag
		if (error && typeof error == 'object')
			nestedUnpackErrors.add(error);
		throw error;
	} finally {
		if (independent) {
			expansionBudget = savedExpansionBudget;
			compiledKeysBudget = savedCompiledKeysBudget;
		}
		nestedDepth = savedNestedDepth;
		betweenValues = savedBetweenValues;
		copyAllowance = savedCopyAllowance;
		srcEnd = savedSrcEnd;
		position = savedPosition;
		stringPosition = savedStringPosition;
		srcStringStart = savedSrcStringStart;
		srcStringEnd = savedSrcStringEnd;
		srcString = savedSrcString;
		strings = savedStrings;
		referenceMap = savedReferenceMap;
		bundledStrings = savedBundledStrings;
		bundlesEnd = savedBundlesEnd;
		arrayAllocationBudget = savedArrayAllocationBudget;
		src = savedSrc;
		sequentialMode = savedSequentialMode;
		fragmentEnd = savedFragmentEnd;
		currentStructures = savedStructures;
		currentStructures.splice(0, currentStructures.length, ...savedStructuresContents);
		currentUnpackr = savedPackr;
		dataView = new DataView(src.buffer, src.byteOffset, src.byteLength);
	}
}
export function clearSource() {
	src = null;
	referenceMap = null;
	currentStructures = null;
}

const builtinExtensions = currentExtensions.slice(0);
const extensionGuards = [];

function unframedExtensionError(type) {
	return new Error('Extension type ' + type + ' read beyond its own data, so a value with it can not be unpacked from fragmented stream input');
}
// the structure scanner assumes an extension reads only its data, or the one value a read extension is given
function guardRead(type, handler, receiver) {
	return function(data, readAt) {
		let start = position;
		// an extension's data is read before it is called, so one in a later value starts past fragmentEnd
		if (start > fragmentEnd)
			return handler.apply(receiver || this, arguments);
		let args = arguments;
		if (typeof readAt === 'function') {
			args = [data, (readPosition) => {
				position = readPosition;
				try {
					let value = read();
					if (position > start)
						throw unframedExtensionError(type);
					return value;
				} finally {
					position = start;
				}
			}];
		}
		let value;
		try {
			value = handler.apply(receiver || this, args);
		} catch (error) {
			if (error && error.incomplete && !nestedUnpackErrors.has(error))
				throw unframedExtensionError(type);
			throw error;
		}
		if (position !== start)
			throw unframedExtensionError(type);
		return value;
	};
}
function guardExtension(type, extension) {
	let guard = typeof extension === 'function' ? guardRead(type, extension) : Object.create(extension);
	// defined rather than assigned, since a frozen extension's properties are read-only on its descendants
	if (typeof extension.read === 'function')
		Object.defineProperty(guard, 'read', { value: guardRead(type, extension.read, extension) });
	if (extension.noBuffer)
		Object.defineProperty(guard, 'noBuffer', { value: true });
	return guard;
}

// the native extractor reads strings ahead to srcEnd, and fails on an incomplete value after the fragmented one
function boundStrings(readString) {
	return function(length) {
		if (position > fragmentEnd)
			return readString(length);
		let savedSrcEnd = srcEnd;
		srcEnd = fragmentEnd;
		try {
			return readString(length);
		} finally {
			srcEnd = savedSrcEnd;
		}
	};
}

// Internal hooks for the streaming structure scanner (scan.js); not part of the public API.
export const _stream = {
	definedStructure,
	startsDefinedId,
	// -1 for an unknown type, else how many values it reads after its data, with 2 for a string bundle
	extensionFollows(type, fixext1) {
		let extension = currentExtensions[type];
		if (!extension)
			return -1;
		if (extension === builtinExtensions[type])
			return type === 0x62 ? 2 : (type === 0x65 || type === 0x69 || type === 0x73 || type === 0x78) ? 1 : 0;
		return fixext1 && extension.read ? 1 : 0;
	},
	isCustomExtension(type) {
		let extension = currentExtensions[type];
		return extension !== undefined && extension !== builtinExtensions[type];
	},
	countKeys(unpackr, bytes) {
		let isolated = Object.create(unpackr);
		if (unpackr.getStructures) {
			isolated.getStructures = () => { throw new Error('Structures not loaded'); };
		}
		if (unpackr.structures) {
			// assigned rather than sliced, to include negative ids
			let structures = isolated.structures = Object.assign([], unpackr.structures);
			structures.restoreStructures = null;
			structures.sharedLength = structures.length;
		}
		return isolated.unpack(bytes).map(asSafeString).length;
	},
	unpackFragmented(unpackr, source, end, extensionTypes) {
		let guarded = [];
		let readers = isNativeAccelerationEnabled && [readFixedString, readString8, readString16, readString32];
		try {
			for (let type of extensionTypes) {
				let extension = currentExtensions[type];
				let cached = extensionGuards[type];
				if (!cached || cached.extension !== extension || cached.read !== extension.read || cached.noBuffer !== extension.noBuffer) {
					cached = extensionGuards[type] = { extension, read: extension.read, noBuffer: extension.noBuffer,
						guard: guardExtension(type, extension) };
				}
				guarded.push(type, extension, cached.guard);
				currentExtensions[type] = cached.guard;
			}
			if (readers) {
				readFixedString = boundStrings(readers[0]);
				readString8 = boundStrings(readers[1]);
				readString16 = boundStrings(readers[2]);
				readString32 = boundStrings(readers[3]);
			}
			fragmentEnd = end;
			return unpackr.unpackMultiple(source);
		} finally {
			fragmentEnd = 0;
			if (readers)
				[readFixedString, readString8, readString16, readString32] = readers;
			for (let i = 0; i < guarded.length; i += 3) {
				if (currentExtensions[guarded[i]] === guarded[i + 2])
					currentExtensions[guarded[i]] = guarded[i + 1];
			}
		}
	}
};

export function addExtension(extension) {
	if (extension.unpack)
		currentExtensions[extension.type] = extension.unpack;
	else
		currentExtensions[extension.type] = extension;
}

export const mult10 = new Array(147); // this is a table matching binary exponents to the multiplier to determine significant digit rounding
for (let i = 0; i < 256; i++) {
	mult10[i] = +('1e' + Math.floor(45.15 - i * 0.30103));
}
export const Decoder = Unpackr;
var defaultUnpackr = new Unpackr({ useRecords: false });
export const unpack = defaultUnpackr.unpack;
export const unpackMultiple = defaultUnpackr.unpackMultiple;
export const decode = defaultUnpackr.unpack;
export const FLOAT32_OPTIONS = {
	NEVER: 0,
	ALWAYS: 1,
	DECIMAL_ROUND: 3,
	DECIMAL_FIT: 4
};
let f32Array = new Float32Array(1);
let u8Array = new Uint8Array(f32Array.buffer, 0, 4);
export function roundFloat32(float32Number) {
	f32Array[0] = float32Number;
	let multiplier = mult10[((u8Array[3] & 0x7f) << 1) | (u8Array[2] >> 7)];
	return ((multiplier * float32Number + (float32Number > 0 ? 0.5 : -0.5)) >> 0) / multiplier;
}
// Marker for downstream libraries (e.g. structon) to detect per-instance
// struct-decoding hooks (this._readStruct, this._onLoadedStructures,
// this._onSaveState).  See `checkedRead` for the dispatch.
Unpackr.SUPPORTS_STRUCT_HOOKS = true;
