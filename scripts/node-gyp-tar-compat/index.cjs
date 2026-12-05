'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');
const { PassThrough, Writable } = require('node:stream');

// npm links this adapter into the locked node-gyp package. Resolve the real
// tar from its toolchain root, which can differ from this source directory.
const toolchainRequire = createRequire(path.resolve(module.parent.path, '../../..', 'package.json'));
const { extract } = toolchainRequire('tar');

// node-gyp pipes a checksum transform into tar when downloading headers. tar
// 8 consumes the archive as input and completes asynchronously after writing it.
exports.extract = function extractHeaders(options) {
  if (options.file !== undefined || options.input !== undefined) return extract(options);

  const input = new PassThrough();
  const extraction = extract({ ...options, input });
  const output = new Writable({
    write(chunk, encoding, callback) {
      input.write(chunk, encoding, callback);
    },
    final(callback) {
      input.end();
      extraction.then(() => callback(), callback);
    },
    destroy(error, callback) {
      input.destroy();
      extraction.then(() => callback(error), (failure) => callback(error ?? failure));
    },
  });
  extraction.catch((error) => output.destroy(error));
  return output;
};
