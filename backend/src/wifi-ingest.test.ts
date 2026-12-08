import test from 'node:test';
import assert from 'node:assert/strict';
import { validDeviceAuthorization } from './wifi-ingest.js';

test('Wi-Fi ingest requires an exact bearer token and rejects an unset secret', () => {
  assert.equal(validDeviceAuthorization('Bearer demo-secret', 'demo-secret'), true);
  assert.equal(validDeviceAuthorization('Bearer wrong-secret', 'demo-secret'), false);
  assert.equal(validDeviceAuthorization(undefined, 'demo-secret'), false);
  assert.equal(validDeviceAuthorization('Bearer demo-secret', ''), false);
});
