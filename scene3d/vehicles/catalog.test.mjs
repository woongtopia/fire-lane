import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import test from 'node:test';
import {VEHICLE_CATALOG, DEFAULT_FIRE_ENGINE_MODEL_ID} from './catalog.js';

test('active fire engines replace the 50m articulated model with the registered small ladder', () => {
  const engines = VEHICLE_CATALOG.filter((entry) => entry.role === 'fire_engine');
  assert.deepEqual(engines.map((entry) => entry.modelId), [
    DEFAULT_FIRE_ENGINE_MODEL_ID, 'fire-engine-light-pump-v1', 'fire-engine-small-ladder-v1',
  ]);
  const entry = engines.at(-1);
  const profile = JSON.parse(readFileSync(new URL(`./generated/${entry.profileFile}`, import.meta.url), 'utf8'));
  assert.equal(profile.model_id, entry.modelId);
  assert.equal(profile.asset, entry.asset);
  assert.deepEqual(profile.dimensions_m, {length: 8.5, body_width: 2.5, height: 3.8});
  assert.equal(profile.source.ledger_ref, 'sources.yaml#vehicle_profiles.items.ladder_small');
  assert.equal(profile.source.dimension_status, 'SPECIFICATION_UPPER_LIMITS');
  assert.equal(profile.source.source_hash_reverified, false);
  assert.equal(existsSync(new URL(`./generated/${entry.asset}`, import.meta.url)), true);
  for (const suffix of ['-profile.json', '-info.json', '.glb']) {
    const relative = suffix === '-profile.json' ? './' : './generated/';
    assert.equal(existsSync(new URL(`${relative}fire-engine-articulated-50${suffix}`, import.meta.url)), false);
  }
});
