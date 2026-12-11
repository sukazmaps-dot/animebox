const assert = require('node:assert/strict');
const fs = require('node:fs');
const config = JSON.parse(fs.readFileSync('wrangler.jsonc', 'utf8'));
assert.equal(config.name, 'animebox-opennext-preview');
assert.equal(config.keep_vars, true, 'keep Dashboard-managed variables during deployment');
assert.deepEqual(Object.keys(config.vars ?? {}), ['ANIMEBOX_RUNTIME']);
assert.equal(config.vars?.ANIMEBOX_RUNTIME, 'cloudflare');
assert.ok((config.r2_buckets ?? []).some(binding =>
  binding.binding === 'NEXT_INC_CACHE_R2_BUCKET' &&
  binding.bucket_name === 'animebox-opennext-preview-cache'));
assert.ok((config.services ?? []).some(binding =>
  binding.binding === 'WORKER_SELF_REFERENCE' &&
  binding.service === 'animebox-opennext-preview'));
assert.equal(config.assets?.binding, 'ASSETS');
assert.ok(!Object.hasOwn(config, 'routes') && !Object.hasOwn(config, 'route'),
  'preview config must not manage production domain routes');
console.log('Cloudflare binding safety passed.');
